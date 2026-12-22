package outbox

import (
	"cmp"
	"errors"
	"io/fs"
	"path/filepath"
	"slices"
	"time"

	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/records"
)

const (
	ledgerVersion = 1
	// A tombstone goes after maximumAge, and the oldest go when there are more than maximumTombstones. The tombstone of a
	// record file that still exists always stays.
	maximumAge        = 180 * 24 * time.Hour
	maximumTombstones = 512
)

// The outcomes that a tombstone records.
const (
	delivered   = "delivered"
	abandoned   = "abandoned"
	quarantined = "quarantined"
)

var tombstoneFields = []string{"sequence", "outcome", "recordSha256", "logicalOutboxId", "kind", "journalId", "eventId", "repairOperationId", "settledAt"}

// tombstone records how a record was settled. An empty text is a member without a value.
type tombstone struct {
	sequence          int64
	outcome           string
	recordSHA256      string
	logicalID         string
	kind              string
	journalID         string
	eventID           string
	repairOperationID string
	settledAt         string
}

// ledger holds the settled records of the outbox in the order of their sequences. A new record always gets a sequence
// above highWater, so no sequence is used twice.
type ledger struct {
	incarnationID string
	highWater     int64
	settled       []tombstone
}

func (l *ledger) find(sequence int64) *tombstone {
	index := slices.IndexFunc(l.settled, func(item tombstone) bool { return item.sequence == sequence })
	if index < 0 {
		return nil
	}
	return &l.settled[index]
}

func (l *ledger) clone() *ledger {
	return &ledger{incarnationID: l.incarnationID, highWater: l.highWater, settled: slices.Clone(l.settled)}
}

// settle adds the tombstone of a record.
func (l *ledger) settle(item entry, outcome, journalID, eventID string) {
	stone := tombstone{sequence: item.sequence, outcome: outcome, recordSHA256: item.sha256, journalID: journalID, eventID: eventID, settledAt: digests.Timestamp(time.Now())}
	if item.record != nil {
		stone.logicalID, stone.kind, stone.repairOperationID = item.record.LogicalID, item.record.Kind, item.record.RepairOperationID
	}
	l.settled = append(l.settled, stone)
}

var errInvalidLedger = errors.New("the ledger is invalid")

// readLedger returns fs.ErrNotExist for an absent ledger, and errInvalidLedger for one whose content breaks a rule.
func (f folder) readLedger() (*ledger, error) {
	data, err := nativefs.ReadUpTo(f.path(ledgerName), j.OutboxLedger.Bytes)
	if errors.Is(err, nativefs.ErrTooLarge) {
		return nil, errInvalidLedger
	}
	if err != nil {
		return nil, err
	}
	root, err := j.Parse(data, j.OutboxLedger)
	if err != nil {
		return nil, errInvalidLedger
	}
	c := &j.Checker{}
	c.Fields(root, "outboxLedgerVersion", "incarnationId", "highWaterSequence", "settled")
	c.Require(c.AnyInteger(c.Property(root, "outboxLedgerVersion")) == ledgerVersion)
	result := &ledger{
		incarnationID: c.Hex(c.Property(root, "incarnationId"), 32),
		highWater:     c.Integer(c.Property(root, "highWaterSequence"), 0, j.MaximumSequence),
	}
	previous := int64(0)
	for _, item := range c.Kind(c.Property(root, "settled"), j.Array).Items {
		stone := readTombstone(c, item)
		c.Require(stone.sequence > previous && stone.sequence <= result.highWater)
		previous = stone.sequence
		result.settled = append(result.settled, stone)
	}
	if c.Failed() {
		return nil, errInvalidLedger
	}
	return result, nil
}

func readTombstone(c *j.Checker, item *j.Value) tombstone {
	c.Fields(item, tombstoneFields...)
	optional := func(name string, read func(*j.Value) string) string {
		if value := c.Property(item, name); !c.Failed() && value.Kind != j.Null {
			return read(value)
		}
		return ""
	}
	stone := tombstone{
		sequence:          c.Integer(c.Property(item, "sequence"), 1, j.MaximumSequence),
		outcome:           c.Choice(c.Property(item, "outcome"), delivered, abandoned, quarantined),
		recordSHA256:      c.Hex(c.Property(item, "recordSha256"), 64),
		logicalID:         optional("logicalOutboxId", c.Text),
		kind:              optional("kind", func(value *j.Value) string { return c.Choice(value, records.Kinds...) }),
		journalID:         optional("journalId", c.Token),
		eventID:           optional("eventId", c.Token),
		repairOperationID: optional("repairOperationId", c.Token),
		settledAt:         c.Utc(c.Property(item, "settledAt")),
	}
	if c.Failed() {
		return stone
	}
	// The bytes of a refused record can be too broken to name it.
	c.Require((stone.logicalID == "") == (stone.kind == "") && (stone.logicalID != "" || stone.outcome == quarantined))
	if stone.logicalID != "" {
		sequence, err := j.LogicalSequence(item.Get("logicalOutboxId"))
		c.Accept(err)
		c.Require(sequence == stone.sequence)
	}
	c.Require((stone.journalID != "") == (stone.outcome == delivered) && (stone.eventID != "") == (stone.outcome == delivered))
	return stone
}

// writeLedger replaces the ledger, after it dropped the tombstones that no longer matter.
func (f folder) writeLedger(l *ledger) error {
	needed, err := f.ledgerEntries()
	if err != nil {
		return err
	}
	if err := f.requireRoom(needed, discoveryLimit); err != nil {
		return err
	}
	present, err := f.entries()
	if err != nil {
		return err
	}
	exists := map[int64]bool{}
	for _, entry := range present {
		if sequence, ok := sequenceOf(entry.Name); ok {
			exists[sequence] = true
		}
	}
	slices.SortFunc(l.settled, func(left, right tombstone) int { return cmp.Compare(left.sequence, right.sequence) })
	if count := len(l.settled); count > 0 {
		l.highWater = max(l.highWater, l.settled[count-1].sequence)
	}
	l.prune(exists, digests.Timestamp(time.Now().Add(-maximumAge)))
	return f.store.WriteDocument(filepath.Join(directoryName, ledgerName), l.json(), j.OutboxLedger)
}

// prune drops old tombstones. All times have the same fixed form, so their text sorts by time.
func (l *ledger) prune(exists map[int64]bool, cutoff string) {
	l.settled = slices.DeleteFunc(l.settled, func(item tombstone) bool { return item.settledAt < cutoff && !exists[item.sequence] })
	excess := len(l.settled) - maximumTombstones
	if excess <= 0 {
		return
	}
	removable := slices.DeleteFunc(slices.Clone(l.settled), func(item tombstone) bool { return exists[item.sequence] })
	slices.SortStableFunc(removable, func(left, right tombstone) int { return cmp.Compare(left.settledAt, right.settledAt) })
	dropped := map[int64]bool{}
	for _, item := range removable[:min(excess, len(removable))] {
		dropped[item.sequence] = true
	}
	l.settled = slices.DeleteFunc(l.settled, func(item tombstone) bool { return dropped[item.sequence] })
}

func (l *ledger) json() []byte {
	settled := j.NewArray()
	for _, item := range l.settled {
		optional := func(text string) *string {
			if text == "" {
				return nil
			}
			return &text
		}
		settled.Raw(j.NewObject().Int("sequence", item.sequence).String("outcome", item.outcome).String("recordSha256", item.recordSHA256).
			NullableString("logicalOutboxId", optional(item.logicalID)).NullableString("kind", optional(item.kind)).
			NullableString("journalId", optional(item.journalID)).NullableString("eventId", optional(item.eventID)).
			NullableString("repairOperationId", optional(item.repairOperationID)).String("settledAt", item.settledAt).Bytes())
	}
	return j.NewObject().Int("outboxLedgerVersion", ledgerVersion).String("incarnationId", l.incarnationID).Int("highWaterSequence", l.highWater).
		Raw("settled", settled.Bytes()).Bytes()
}

// loadLedger reads the ledger. It replaces an absent or invalid one with a new ledger of another incarnation, so that no
// identifier of the lost ledger comes back, and reports whether that lost anything.
func (f folder) loadLedger(names []string) (result *ledger, lost bool, err error) {
	result, err = f.readLedger()
	if err == nil {
		return result, false, nil
	}
	absent := errors.Is(err, fs.ErrNotExist)
	if !absent && !errors.Is(err, errInvalidLedger) {
		return nil, false, err
	}
	result = &ledger{incarnationID: newToken()}
	needed, err := f.ledgerEntries()
	if err != nil {
		return nil, false, err
	}
	if len(names) > 0 {
		result.highWater, _ = sequenceOf(names[len(names)-1])
		// The records below the new ledger may all need a tombstone and the quarantine.
		missing, err := f.quarantineEntry()
		if err != nil {
			return nil, false, err
		}
		needed += 2 + missing
	}
	if err := f.requireRoom(needed, discoveryLimit); err != nil {
		return nil, false, err
	}
	if err := f.writeLedger(result); err != nil {
		return nil, false, err
	}
	return result, !absent || len(names) > 0, nil
}

// nextSequence returns the sequence of a new record, or false when none is left.
func (l *ledger) nextSequence(highestFile int64) (int64, bool) {
	highest := max(l.highWater, highestFile)
	return highest + 1, highest < j.MaximumSequence
}
