package outbox

import (
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/records"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/warnings"
)

func emptyFolder(t *testing.T) folder {
	t.Helper()
	f := folder{store: state.At(t.TempDir()), operational: warnings.NewSink(warnings.TurnOperational)}
	if err := errors.Join(f.store.Prepare(), makeDirectory(f.store.Path(directoryName))); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f folder) put(t *testing.T, name, content string) {
	t.Helper()
	if err := os.WriteFile(f.path(name), []byte(content), 0o666); err != nil {
		t.Fatal(err)
	}
}

func (f folder) fill(t *testing.T, count int) {
	t.Helper()
	for index := range count {
		f.put(t, fmt.Sprintf("other-%d", index), "")
	}
}

func hashOf(content string) string { return records.SHA256([]byte(content)) }

func TestOnlyLegalNamesBelongToTheOutbox(t *testing.T) {
	token := strings.Repeat("a", 32)
	for name, want := range map[string]int64{
		"event-0000000000000001.json": 1, nameOf(j.MaximumSequence): j.MaximumSequence,
		"event-0000000000000000.json": 0, "event-9007199254740992.json": 0, "event-1.json": 0, "Event-0000000000000001.json": 0, "event-0000000000000001.json\n": 0, "xevent-0000000000000001.json": 0,
	} {
		sequence, ok := sequenceOf(name)
		if ok != (want != 0) || ok && sequence != want {
			t.Errorf("%q holds the sequence %d, %v", name, sequence, ok)
		}
		if isSibling(name+"."+token+".tmp") != ok || isSibling(name+"."+token+".bak") != ok || isQuarantined(name+"."+token+".invalid") != ok {
			t.Errorf("the files beside %q are judged in another way", name)
		}
	}
	for _, name := range []string{ledgerName, ledgerName + "." + strings.ToUpper(token) + ".tmp", ledgerName + "." + token, ledgerName + "." + token + ".invalid"} {
		if isSibling(name) || isQuarantined(name) {
			t.Errorf("%q counts as residue", name)
		}
	}
	if !isSibling(ledgerName + "." + token + ".tmp") {
		t.Error("a staged ledger does not count as residue")
	}
}

func stoneAt(sequence int64, settledAt string) tombstone {
	return tombstone{sequence: sequence, outcome: abandoned, recordSHA256: strings.Repeat("a", 64), logicalID: fmt.Sprintf("%s-%d", strings.Repeat("b", 32), sequence), kind: "consumed", settledAt: settledAt}
}

func TestPruningKeepsWhatAFileStillNeeds(t *testing.T) {
	at := func(minutes int) string {
		return digests.Timestamp(time.Date(2020, 1, 1, 0, minutes, 0, 0, time.UTC))
	}
	t.Run("by age", func(t *testing.T) {
		l := &ledger{settled: []tombstone{stoneAt(1, at(0)), stoneAt(2, at(0)), stoneAt(3, at(1)), stoneAt(4, at(2))}}
		l.prune(map[int64]bool{2: true}, at(1))
		if len(l.settled) != 3 || l.settled[0].sequence != 2 || l.settled[1].sequence != 3 {
			t.Errorf("the rest is %+v", l.settled)
		}
	})
	t.Run("by count", func(t *testing.T) {
		l := &ledger{}
		// The highest sequences have the oldest times.
		for index := range maximumTombstones + 3 {
			l.settled = append(l.settled, stoneAt(int64(index+1), at(10000-index)))
		}
		last := int64(maximumTombstones + 3)
		l.prune(map[int64]bool{last: true}, at(0))
		if len(l.settled) != maximumTombstones || l.find(last) == nil || l.find(last-1) != nil || l.find(last-3) != nil || l.find(last-4) == nil {
			t.Errorf("%d tombstones stay, and the last is %d", len(l.settled), l.settled[len(l.settled)-1].sequence)
		}
	})
	t.Run("when every file exists", func(t *testing.T) {
		l, exists := &ledger{}, map[int64]bool{}
		for index := range maximumTombstones + 3 {
			l.settled = append(l.settled, stoneAt(int64(index+1), at(0)))
			exists[int64(index+1)] = true
		}
		l.prune(exists, at(1))
		if len(l.settled) != maximumTombstones+3 {
			t.Errorf("%d tombstones stay", len(l.settled))
		}
	})
}

func TestALedgerOfTheLargestSizeSurvivesARoundTrip(t *testing.T) {
	f := emptyFolder(t)
	written := &ledger{incarnationID: strings.Repeat("b", 32)}
	now := digests.Timestamp(time.Now())
	// The ledger needs its own budget, because the longest tokens make it larger than a configuration may be.
	token := strings.Repeat(string(rune(0x10000)), 128)
	for index := range maximumTombstones {
		stone := stoneAt(j.MaximumSequence-int64(index), now)
		stone.outcome, stone.kind, stone.journalID, stone.eventID, stone.repairOperationID = delivered, "resync", token, token, token
		written.settled = append(written.settled, stone)
	}
	if err := f.writeLedger(written); err != nil {
		t.Fatal(err)
	}
	read, err := f.readLedger()
	if err != nil {
		t.Fatal(err)
	}
	if size := len(written.json()); size <= j.Config.Bytes {
		t.Errorf("the ledger has only %d bytes", size)
	}
	if string(read.json()) != string(written.json()) || read.highWater != j.MaximumSequence || len(read.settled) != maximumTombstones {
		t.Error("the ledger changed on its way")
	}
	if _, ok := read.nextSequence(0); ok {
		t.Error("a sequence follows the last one")
	}
}

func TestASettlementExplainsARecordThatIsNotPending(t *testing.T) {
	const hash = "hash"
	stone := stoneAt(3, "")
	stone.recordSHA256, stone.outcome, stone.journalID, stone.eventID = hash, delivered, "journal", "event"
	refused := tombstone{sequence: 4, outcome: quarantined, recordSHA256: hash}
	l := &ledger{settled: []tombstone{stone, refused, stoneAt(5, "")}}
	delivery := Delivery{LogicalID: stone.logicalID, Sequence: 3, RecordSHA256: hash, JournalID: "journal", EventID: "event"}
	with := func(change func(*Delivery)) Delivery {
		changed := delivery
		change(&changed)
		return changed
	}
	for _, test := range []struct {
		delivery Delivery
		want     string
	}{
		{delivery, ""},
		{with(func(d *Delivery) { d.EventID = "another" }), "settlement-conflict"},
		{with(func(d *Delivery) { d.JournalID = "another" }), "settlement-conflict"},
		{with(func(d *Delivery) { d.RecordSHA256 = "another" }), "settlement-conflict"},
		{with(func(d *Delivery) { d.LogicalID, d.Sequence = l.settled[2].logicalID, 5 }), "settlement-conflict"},
		{with(func(d *Delivery) { d.LogicalID, d.Sequence = "x-4", 4 }), "settlement-quarantined"},
		{with(func(d *Delivery) { d.LogicalID, d.Sequence, d.RecordSHA256 = "x-4", 4, "another" }), "settlement-unknown"},
		{with(func(d *Delivery) { d.LogicalID, d.Sequence = "x-9", 9 }), "settlement-unknown"},
	} {
		outcome, err := l.settlementOf(test.delivery)
		var failure *reply.Failure
		switch {
		case test.want == "" && (err != nil || outcome != reply.AlreadySettled):
			t.Errorf("%+v gives %q, %v", test.delivery, outcome, err)
		case test.want != "" && (!errors.As(err, &failure) || failure.Reason != test.want):
			t.Errorf("%+v gives %v instead of %s", test.delivery, err, test.want)
		}
	}
}

func TestTheLedgerNeedsRoomForItsOldAndNewBytes(t *testing.T) {
	f := emptyFolder(t)
	f.fill(t, discoveryLimit-1)
	l := &ledger{incarnationID: strings.Repeat("b", 32)}

	// The first ledger adds one entry, and every later one adds two for a moment.
	if err := f.writeLedger(l); err != nil {
		t.Fatalf("a first ledger in the last place gives %v", err)
	}
	before, err := os.ReadFile(f.path(ledgerName))
	if err != nil {
		t.Fatal(err)
	}
	l.highWater = 5
	for _, free := range []int{0, 1} {
		if free > 0 {
			f.remove(fmt.Sprintf("other-%d", free))
		}
		if err := f.writeLedger(l); !errors.Is(err, errNoRoom) {
			t.Errorf("%d free entries give %v", free, err)
		}
	}
	if after, err := os.ReadFile(f.path(ledgerName)); err != nil || string(after) != string(before) {
		t.Errorf("a refused write changed the ledger, %v", err)
	}
	f.remove("other-2")
	if err := f.writeLedger(l); err != nil {
		t.Errorf("two free entries give %v", err)
	}
	f.fill(t, discoveryLimit)
	if _, err := f.records(); !errors.Is(err, nativefs.ErrTooLarge) {
		t.Errorf("an overcrowded folder gives %v", err)
	}
	if err := f.writeLedger(l); err == nil {
		t.Error("a ledger was written into an overcrowded folder")
	}
}

func TestAFullFolderTakesNoFirstLedger(t *testing.T) {
	f := emptyFolder(t)
	f.fill(t, discoveryLimit)
	if err := f.writeLedger(&ledger{incarnationID: strings.Repeat("b", 32)}); !errors.Is(err, errNoRoom) {
		t.Errorf("a full folder gives %v", err)
	}
	if nativefs.IsFile(f.path(ledgerName)) {
		t.Error("the ledger was written")
	}
}

// The runtime, the design and the state of earlier releases rely on these values.
func TestTheLimitsOfTheOutbox(t *testing.T) {
	limits := []int{PendingLimit, childLimit, discoveryLimit, quarantineEntries, maximumTombstones, int(maximumAge / (24 * time.Hour))}
	if expected := []int{16, 1024, 1032, 64, 512, 180}; !slices.Equal(limits, expected) {
		t.Errorf("the limits are %v instead of %v", limits, expected)
	}
	if expected := (j.Budget{Bytes: 8388608, Tokens: 65536, TextBytes: 4194304}); j.OutboxLedger != expected {
		t.Errorf("the budget of the ledger is %+v", j.OutboxLedger)
	}
}

func TestAWriteOfTheLedgerLooksForTheFilesOfItsTombstones(t *testing.T) {
	f := emptyFolder(t)
	f.put(t, nameOf(1), "x")
	old := digests.Timestamp(time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	if err := f.writeLedger(&ledger{incarnationID: strings.Repeat("b", 32), settled: []tombstone{stoneAt(1, old), stoneAt(2, old)}}); err != nil {
		t.Fatal(err)
	}
	read, err := f.readLedger()
	if err != nil {
		t.Fatal(err)
	}
	if len(read.settled) != 1 || read.settled[0].sequence != 1 || read.highWater != 2 {
		t.Errorf("the ledger is %s", read.json())
	}
}

func TestAnOvercrowdedFolderKeepsItsResidue(t *testing.T) {
	f := emptyFolder(t)
	residue := ledgerName + "." + strings.Repeat("a", 32) + ".tmp"
	f.put(t, residue, "")
	f.fill(t, discoveryLimit)
	if err := f.removeSiblings(); !errors.Is(err, nativefs.ErrTooLarge) {
		t.Errorf("the folder gives %v", err)
	}
	if !nativefs.IsFile(f.path(residue)) {
		t.Error("a folder that nobody listed completely lost a file")
	}
}

// heldForReading keeps a file from being deleted.
func (f folder) heldForReading(t *testing.T, name string) (release func()) {
	t.Helper()
	file, err := nativefs.HoldForReading(f.path(name))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })
	return func() { _ = file.Close() }
}

func TestResidueThatCannotBeDeletedStillTakesItsPlace(t *testing.T) {
	f := emptyFolder(t)
	residue := nameOf(1) + "." + strings.Repeat("a", 32) + ".bak"
	f.put(t, residue, "")
	f.fill(t, discoveryLimit-1)
	l := &ledger{incarnationID: strings.Repeat("b", 32)}
	release := f.heldForReading(t, residue)

	if err := f.removeSiblings(); err != nil {
		t.Fatal(err)
	}
	if err := f.writeLedger(l); !errors.Is(err, errNoRoom) {
		t.Errorf("the residue takes no place: %v", err)
	}
	if list := f.operational.List(); len(list) != 1 || list[0].Code != warnings.CleanupDegraded {
		t.Errorf("the warnings are %v", list)
	}
	release()
	if err := errors.Join(f.removeSiblings(), f.writeLedger(l)); err != nil {
		t.Errorf("a later command still has no room: %v", err)
	}
}

func TestAQuarantineThatCannotShrinkTakesNothing(t *testing.T) {
	f := emptyFolder(t)
	if err := f.prepareQuarantine(); err != nil {
		t.Fatal(err)
	}
	at := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	oldest := ""
	for sequence := range int64(quarantineEntries) {
		name := fmt.Sprintf("%s/%s.%032x.invalid", quarantineName, nameOf(sequence+1), sequence)
		f.put(t, name, "")
		if sequence == 0 {
			oldest = name
			if err := os.Chtimes(f.path(name), at, at); err != nil {
				t.Fatal(err)
			}
		}
	}
	f.put(t, nameOf(99), "x")
	release := f.heldForReading(t, oldest)

	f.quarantine(nameOf(99), hashOf("x"))

	release()
	entries, err := list(f.path(quarantineName))
	if err != nil || len(entries) != quarantineEntries || !nativefs.IsFile(f.path(nameOf(99))) {
		t.Errorf("the quarantine has %d files, %v", len(entries), err)
	}
	if list := f.operational.List(); len(list) != 1 || list[0].Code != warnings.CleanupDegraded {
		t.Errorf("the warnings are %v", list)
	}
}

func TestOnlyAResyncAnswersARepeatedRepair(t *testing.T) {
	stone := stoneAt(1, "")
	stone.repairOperationID = "repair"
	for kind, live := range map[string]bool{records.Resync: true, records.Snapshot: false, records.Consumed: false} {
		stone.kind = kind
		if _, ok := (&Outbox{ledger: &ledger{settled: []tombstone{stone}}}).LiveResync("repair"); ok != live {
			t.Errorf("%s: %v", kind, ok)
		}
	}
}

func TestALedgerThatIsNoFileIsNotReplaced(t *testing.T) {
	f := emptyFolder(t)
	if err := makeDirectory(f.path(ledgerName)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.loadLedger(nil); err == nil {
		t.Error("a folder was taken for a ledger")
	}
	if _, err := f.ledgerEntries(); err == nil {
		t.Error("a folder was taken for an old ledger")
	}
	if !nativefs.IsDirectory(f.path(ledgerName)) {
		t.Error("the folder is gone")
	}
}

func TestARecordThatChangedStaysWhereItIs(t *testing.T) {
	f := emptyFolder(t)
	name := nameOf(1)
	f.put(t, name, "new")
	o := &Outbox{folder: f}

	f.quarantine(name, hashOf("old"))
	o.retire(name, hashOf("old"))

	if data, err := os.ReadFile(f.path(name)); err != nil || string(data) != "new" {
		t.Errorf("the record holds %q, %v", data, err)
	}
	if list := f.operational.List(); len(list) != 1 || list[0].Code != warnings.CleanupDegraded {
		t.Errorf("the warnings are %v", list)
	}
	f.quarantine(name, hashOf("new"))
	if nativefs.IsFile(f.path(name)) {
		t.Error("an unchanged record was not moved")
	}
}

func TestTheQuarantineKeepsWhatItDoesNotKnow(t *testing.T) {
	// Arrange
	f := emptyFolder(t)
	if err := f.prepareQuarantine(); err != nil {
		t.Fatal(err)
	}
	invalid := func(sequence int64) string {
		return fmt.Sprintf("%s/%s.%032x.invalid", quarantineName, nameOf(sequence), sequence)
	}
	for index := range quarantineEntries - 2 {
		f.put(t, fmt.Sprintf("%s/unknown-%d", quarantineName, index), "")
	}
	for sequence := int64(1); sequence <= 2; sequence++ {
		f.put(t, invalid(sequence), "")
		// The second one is older.
		at := time.Date(2020, 1, 1, 0, 0, int(10-sequence), 0, time.UTC)
		if err := os.Chtimes(f.path(invalid(sequence)), at, at); err != nil {
			t.Fatal(err)
		}
	}

	// Act and assert
	if err := f.prepareQuarantine(); err != nil {
		t.Fatal(err)
	}
	if !nativefs.IsFile(f.path(invalid(1))) || nativefs.IsFile(f.path(invalid(2))) {
		t.Error("the oldest refused record did not make room")
	}
	f.put(t, quarantineName+"/unknown-more", "")
	f.put(t, quarantineName+"/unknown-most", "")
	f.put(t, nameOf(9), "x")
	f.quarantine(nameOf(9), hashOf("x"))
	if !nativefs.IsFile(f.path(nameOf(9))) || !nativefs.IsFile(f.path(invalid(1))) {
		t.Error("a full quarantine took another record or lost one")
	}
	if list := f.operational.List(); len(list) != 1 || list[0].Code != warnings.CleanupDegraded {
		t.Errorf("the warnings are %v", list)
	}
}

func TestAMarkerThatIsTooLongIsInvalid(t *testing.T) {
	store := emptyFolder(t).store
	if err := os.WriteFile(store.Path(state.ConsumerFile), make([]byte, j.Config.Bytes+1), 0o666); err != nil {
		t.Fatal(err)
	}
	var failure *reply.Failure
	if err := RequireOwner(store, reply.OwnerBridge); !errors.As(err, &failure) || failure.Reason != "consumer-owner-invalid" {
		t.Errorf("the owner gives %v", err)
	}
}
