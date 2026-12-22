package outbox

import (
	"errors"
	"io/fs"
	"os"
	"slices"

	"companion-core/adapter"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/records"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/warnings"
)

// mode is what a reconciliation does with a record that it refuses.
type mode int

const (
	// normal stops at a refused record.
	normal mode = iota
	// repair keeps refused records for a fence below a durable resync. It also asks the adapter about each record.
	repair
	// release removes the baseline and then fences refused records.
	release
)

// entry is a record file. The record is nil if its bytes do not identify it, and only the newest pending one keeps its
// state.
type entry struct {
	name     string
	sequence int64
	sha256   string
	record   *records.Record
}

// Outbox is the reconciled outbox: its ledger is valid, the residue of interrupted commands is gone, and the baseline
// reflects the newest pending record.
type Outbox struct {
	folder
	receipt     *warnings.Sink
	ledger      *ledger
	pending     []entry
	rejected    []entry
	highestFile int64
	// baselineRemoved and hadRecords describe a release.
	baselineRemoved bool
	hadRecords      bool
}

func failed(class, reason string) error { return &reply.Failure{Class: class, Reason: reason} }

func failedOutbox(reason string) error { return failed(reply.Outbox, reason) }

func makeDirectory(path string) error { return os.MkdirAll(path, 0o777) }

// Open reconciles the outbox for a publication or a settlement. An error is a reply.Failure.
func Open(store state.Store, operational, receipt *warnings.Sink) (*Outbox, error) {
	return reconcile(store, normal, nil, operational, receipt)
}

// OpenForRepair reconciles the outbox for a resync. It admits only records that the adapter accepts, and keeps the others
// for Fence.
func OpenForRepair(store state.Store, config *adapter.Config, operational, receipt *warnings.Sink) (*Outbox, error) {
	return reconcile(store, repair, config, operational, receipt)
}

func reconcile(store state.Store, how mode, config *adapter.Config, operational, receipt *warnings.Sink) (*Outbox, error) {
	o := &Outbox{folder: folder{store: store, operational: operational}, receipt: receipt}
	setup := failedOutbox("outbox-setup-failed")
	if makeDirectory(store.Path(directoryName)) != nil || o.removeSiblings() != nil {
		return nil, setup
	}
	names, err := o.records()
	if err != nil {
		return nil, setup
	}
	if len(names) > 0 {
		o.highestFile, _ = sequenceOf(names[len(names)-1])
	}
	lost := false
	if o.ledger, lost, err = o.loadLedger(names); err != nil {
		return nil, setup
	}
	if lost && receipt != nil {
		receipt.Add(warnings.OutboxLedgerRebuilt, "")
	}
	admission := admission{mode: how, config: config}
	unsettled, refused, err := o.retireSettled(names, admission)
	if err != nil {
		return nil, err
	}
	o.hadRecords = len(unsettled) > 0 || len(refused) > 0
	if how == release {
		if err := o.releaseBaseline(len(unsettled), len(refused)); err != nil {
			return nil, err
		}
	}
	for _, name := range unsettled {
		item, accepted, err := o.admit(name, admission)
		if err != nil {
			return nil, err
		}
		if !accepted {
			refused = append(refused, item)
			continue
		}
		if count := len(o.pending); count > 0 {
			o.pending[count-1].record.State, o.pending[count-1].record.Baseline = nil, nil
		}
		o.pending = append(o.pending, item)
	}
	switch {
	case how == repair:
		o.rejected = refused
	case len(refused) > 0 && how == normal:
		return nil, failedOutbox("outbox-record-invalid")
	case how == release:
		err = o.fence(refused)
	}
	if how != release {
		err = o.applyNewest()
	}
	if err != nil {
		return nil, err
	}
	return o, nil
}

// retireSettled finishes the removal of the records that the ledger already settles, and returns the others.
func (o *Outbox) retireSettled(names []string, admission admission) (unsettled []string, refused []entry, err error) {
	setup := failedOutbox("outbox-setup-failed")
	for _, name := range names {
		sequence, _ := sequenceOf(name)
		stone := o.ledger.find(sequence)
		if stone == nil {
			unsettled = append(unsettled, name)
			continue
		}
		file, err := o.read(name)
		if err != nil {
			return nil, nil, setup
		}
		switch {
		case file.sha256 == stone.recordSHA256 && stone.outcome == quarantined:
			o.quarantine(name, file.sha256)
			continue
		case file.sha256 == stone.recordSHA256:
			o.retire(name, file.sha256)
			continue
		case admission.mode == normal:
			return nil, nil, setup
		}
		// The file changed after it was settled, so neither its old tombstone nor its new content can be trusted.
		record, accepted, err := admission.judge(file, sequence)
		if err != nil {
			return nil, nil, err
		}
		if accepted && admission.mode == repair {
			return nil, nil, setup
		}
		refused = append(refused, entry{name: name, sequence: sequence, sha256: file.sha256, record: record})
	}
	return unsettled, refused, nil
}

// retire deletes a settled record that still holds the settled bytes.
func (o *Outbox) retire(name, sha256 string) {
	if o.requireContent(name, sha256) != nil {
		o.operational.Add(warnings.CleanupDegraded, "")
		return
	}
	o.remove(name)
}

func (o *Outbox) admit(name string, admission admission) (item entry, accepted bool, err error) {
	sequence, _ := sequenceOf(name)
	file, err := o.read(name)
	if err != nil {
		return entry{}, false, failedOutbox("outbox-setup-failed")
	}
	record, accepted, err := admission.judge(file, sequence)
	return entry{name: name, sequence: sequence, sha256: file.sha256, record: record}, accepted, err
}

// admission decides whether a record file is a valid record.
type admission struct {
	mode   mode
	config *adapter.Config
}

// judge returns the record that the bytes identify, or nil, and whether the record is valid.
func (a admission) judge(file content, sequence int64) (*records.Record, bool, error) {
	record, err := records.Read(file.data, sequence)
	if err != nil {
		return nil, false, nil
	}
	if a.mode != repair {
		return record, true, nil
	}
	switch err := a.config.Admit(record.State); {
	case errors.Is(err, adapter.ErrRejected):
		return record, false, nil
	case err != nil:
		return nil, false, failed(reply.Compute, reply.ValidatorFailed)
	}
	return record, true, nil
}

// releaseBaseline removes the baseline, so that the next consumer starts from a reset. It first makes sure that the
// ledger writes that must follow have room.
func (o *Outbox) releaseBaseline(unsettled, refused int) error {
	writes := 0
	switch {
	case unsettled > 0:
		// Some of the records can need a fence, and the others are then abandoned in a second write.
		writes = 2
	case refused > 0:
		writes = 1
	}
	needed := 2 * writes
	if writes > 0 {
		missing, err := o.quarantineEntry()
		if err != nil {
			return failedOutbox("outbox-write-failed")
		}
		needed += missing
	}
	err := o.requireRoom(needed, discoveryLimit)
	if err == nil {
		o.baselineRemoved, err = o.store.RemoveBaseline()
	}
	if err != nil {
		return failedOutbox("outbox-write-failed")
	}
	return nil
}

// fence settles refused records as quarantined in one write of the ledger, and then moves their files. The next
// reconciliation finishes a move that fails.
func (o *Outbox) fence(refused []entry) error {
	if len(refused) == 0 {
		return nil
	}
	failure := failedOutbox("outbox-write-failed")
	next := o.ledger.clone()
	for _, item := range refused {
		if o.requireContent(item.name, item.sha256) != nil {
			return failure
		}
		// A record that changed after it was settled has a tombstone for its old content.
		next.settled = slices.DeleteFunc(next.settled, func(stone tombstone) bool { return stone.sequence == item.sequence })
		next.settle(item, quarantined, "", "")
	}
	needed, err := o.ledgerEntries()
	if err != nil {
		return failure
	}
	missing, err := o.quarantineEntry()
	if err != nil || o.requireRoom(needed+missing, discoveryLimit) != nil || o.writeLedger(next) != nil {
		return failure
	}
	o.ledger = next
	for _, item := range refused {
		o.quarantine(item.name, item.sha256)
	}
	return nil
}

// applyNewest makes the state of the newest pending record the baseline, if the command that committed the record ended
// before it did so.
func (o *Outbox) applyNewest() error {
	if len(o.pending) == 0 {
		return nil
	}
	newest := o.pending[len(o.pending)-1].record
	baseline := o.store.ReadBaseline()
	switch baseline.Status {
	case state.Unreadable:
		return failed(reply.Compute, "baseline-read-failed")
	case state.Valid:
		if records.SameTarget(baseline.Document, newest.State) {
			return nil
		}
		outstanding := newest.Baseline.Kind != j.Null && records.SameTarget(newest.Baseline, baseline.Document)
		if !outstanding && supersedes(baseline.Document, newest.State) {
			return nil
		}
	}
	if o.store.WriteBaseline(newest.State) != nil {
		return failedOutbox("outbox-apply-failed")
	}
	return nil
}

// supersedes reports whether a baseline is newer than the state of a record.
func supersedes(baseline, target *j.Value) bool {
	order, comparable := digests.IdentityOf(baseline.Get("source")).Compare(digests.IdentityOf(target.Get("source")))
	return comparable && (order > 0 || order == 0 && baseline.Get("generatedAt").Str > target.Get("generatedAt").Str)
}

// Commit writes a new record, which must not exist. The record is durable when Commit returns without an error.
func (o *Outbox) Commit(sequence int64, data []byte) error {
	return nativefs.PublishNew(o.path(nameOf(sequence)), data)
}

// Next returns the identity of a new record, or a reply.Failure if too many records wait for the runtime, or if the folder
// or the sequence leaves no room for one. A resync may exceed the limit on waiting records, and it may use the entries that
// are kept free for repairs.
func (o *Outbox) Next(resync bool) (incarnationID string, sequence int64, err error) {
	missing, err := o.quarantineEntry()
	// The record is staged and renamed in place. A later settlement needs two entries for the ledger.
	needed, limit := 1+2+missing+1, childLimit
	if resync {
		needed, limit = 1+2+missing, discoveryLimit
		if len(o.rejected) > 0 {
			needed += 2
		}
	}
	if err != nil || !resync && len(o.pending) >= PendingLimit || o.requireRoom(needed, limit) != nil {
		return "", 0, failedOutbox("outbox-full")
	}
	sequence, ok := o.ledger.nextSequence(o.highestFile)
	if !ok {
		return "", 0, failedOutbox("outbox-sequence-exhausted")
	}
	return o.ledger.incarnationID, sequence, nil
}

// Identity names a record that exists or existed.
type Identity struct {
	Kind      string
	LogicalID string
	Sequence  int64
}

// LiveResync returns the newest resync of a repair operation, if the record is pending or settled and lies above every
// refused record. A refused record can hold a change that the runtime never saw, so only a resync above it repeats the
// whole state.
func (o *Outbox) LiveResync(repairOperationID string) (Identity, bool) {
	newest := Identity{}
	consider := func(kind, repair, logicalID string, sequence int64) {
		if kind == records.Resync && repair == repairOperationID && sequence > newest.Sequence {
			newest = Identity{Kind: kind, LogicalID: logicalID, Sequence: sequence}
		}
	}
	for _, item := range o.pending {
		consider(item.record.Kind, item.record.RepairOperationID, item.record.LogicalID, item.sequence)
	}
	for _, item := range o.ledger.settled {
		if item.outcome != quarantined {
			consider(item.kind, item.repairOperationID, item.logicalID, item.sequence)
		}
	}
	highestRefused := int64(0)
	for _, item := range o.rejected {
		highestRefused = max(highestRefused, item.sequence)
	}
	return newest, newest.Sequence > highestRefused
}

// Fence settles the records that OpenForRepair refused, once a resync above them is durable. A failure only gives a
// warning, because the resync already repeats the whole state and the next repair tries again.
func (o *Outbox) Fence() {
	if o.fence(o.rejected) != nil {
		o.receipt.Add(warnings.OutboxQuarantineFailed, "")
	}
}

// countRecords counts the record files without a look at the ledger.
func countRecords(store state.Store) (int, error) {
	entries, err := nativefs.Entries(store.Path(directoryName), state.MaximumEntries, state.MaximumNameBytes)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	count := 0
	for _, entry := range entries {
		if entry.IsFile() && isRecordName(entry.Name) {
			count++
		}
	}
	return count, err
}
