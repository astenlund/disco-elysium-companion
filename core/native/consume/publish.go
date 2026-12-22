package consume

import (
	"errors"
	"time"

	"companion-core/adapter"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/outbox"
	"companion-core/records"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/warnings"
)

// Request is what the runtime asks a publication for.
type Request struct {
	Principal string
	// RequireRecord asks for a snapshot when nothing changed.
	RequireRecord bool
	// RepairOperationID asks for a resync, which repeats the whole state. A repeated request finds the earlier resync.
	RepairOperationID string
}

func (r Request) resync() bool { return r.RepairOperationID != "" }

// Sinks collect the warnings of a publication.
type Sinks struct {
	// Attempt and Operational go into the record, and Operational and Receipt into the receipt.
	Attempt, Operational, Receipt *warnings.Sink
}

// Published is the result of a publication.
type Published struct {
	// Outcome is reply.Committed, reply.Unchanged or reply.Replayed.
	Outcome string
	// Record is empty for an unchanged state.
	Record outbox.Identity
	Target *j.Value
	// BaselineApplied and CacheDegraded describe the steps after a record was committed.
	BaselineApplied bool
	CacheDegraded   bool
}

// Publish stores the change as a record for the runtime and makes the current digest the baseline. An error is a Failure.
// Nothing fails the publication after the record is durable, because the next command repairs an unfinished step.
func Publish(store state.Store, config *adapter.Config, acquired Acquisition, request Request, sinks Sinks) (*Published, error) {
	release, err := lock(store)
	if err != nil {
		return nil, err
	}
	defer release()
	if err := outbox.RequireOwner(store, reply.OwnerRuntime); err != nil {
		return nil, wrap(err)
	}
	box, err := open(store, config, request, sinks)
	if err != nil {
		return nil, wrap(err)
	}
	pair, err := freeze(store, config, &acquired.Floor)
	if err != nil {
		return nil, err
	}
	target := pair.target
	kind, baseline := records.Consumed, pair.baseline
	switch {
	case request.resync():
		if live, ok := box.LiveResync(request.RepairOperationID); ok {
			box.Fence()
			return &Published{Outcome: reply.Replayed, Record: live, Target: target}, nil
		}
		kind, baseline = records.Resync, nil
	case baseline != nil && records.SameTarget(baseline, target):
		if !request.RequireRecord {
			return &Published{Outcome: reply.Unchanged, Target: target}, nil
		}
		kind = records.Snapshot
	}
	incarnation, sequence, err := box.Next(request.resync())
	if err != nil {
		return nil, withTarget(err, target)
	}
	diff, err := config.Diff(baseline, target, sinks.Attempt)
	if err != nil {
		return nil, fail(reply.Compute, adapter.DiffReason(err), target)
	}
	data := document{
		incarnationID: incarnation, sequence: sequence, kind: kind, request: request, config: config,
		baseline: baseline, target: target, diff: diff, acquired: acquired, sinks: sinks,
	}.json(time.Now())
	if err := check(data, sequence, config, target); err != nil {
		return nil, err
	}
	if err := box.Commit(sequence, data); err != nil {
		return nil, fail(reply.OutboxNotConsumed, commitReason(err), target)
	}
	if request.resync() {
		box.Fence()
	}
	result := &Published{
		Outcome: reply.Committed,
		Record:  outbox.Identity{Kind: kind, LogicalID: records.LogicalID(incarnation, sequence), Sequence: sequence},
		Target:  target,
	}
	// A snapshot leaves the baseline as it is.
	result.BaselineApplied = kind == records.Snapshot || store.WriteBaseline(target) == nil
	if !result.BaselineApplied {
		sinks.Receipt.Add(warnings.OutboxApplyDeferred, "")
		result.CacheDegraded = true
		return result, nil
	}
	// The record already carries the warnings of its own diff, so those of the cache are dropped.
	result.CacheDegraded = refreshCache(store, config, target, warnings.NewSink(warnings.Diff), sinks.Receipt) != ""
	return result, nil
}

func open(store state.Store, config *adapter.Config, request Request, sinks Sinks) (*outbox.Outbox, error) {
	if request.resync() {
		return outbox.OpenForRepair(store, config, sinks.Operational, sinks.Receipt)
	}
	return outbox.Open(store, sinks.Operational, sinks.Receipt)
}

func withTarget(err error, target *j.Value) error {
	var failure *reply.Failure
	if errors.As(err, &failure) {
		return fail(failure.Class, failure.Reason, target)
	}
	return err
}

// document is the content of a new record.
type document struct {
	incarnationID string
	sequence      int64
	kind          string
	request       Request
	config        *adapter.Config
	baseline      *j.Value
	target        *j.Value
	diff          *j.Value
	acquired      Acquisition
	sinks         Sinks
}

func (d document) json(now time.Time) []byte {
	out := j.NewObject().Int("stateEventVersion", records.Version).String("logicalOutboxId", records.LogicalID(d.incarnationID, d.sequence)).
		String("incarnationId", d.incarnationID).Int("sequence", d.sequence).String("kind", d.kind).String("createdAt", digests.Timestamp(now)).
		String("principal", d.request.Principal)
	if d.request.resync() {
		out.String("repairOperationId", d.request.RepairOperationID)
	} else {
		out.Null("repairOperationId")
	}
	out.Int("adapterVersion", d.config.AdapterVersion).String("game", d.config.Game)
	if d.baseline == nil {
		out.Null("baseline")
	} else {
		out.Raw("baseline", records.Target(d.baseline))
	}
	list := warnings.Sorted(d.sinks.Attempt.List(), d.sinks.Operational.List())
	return out.Raw("sourceFloor", d.acquired.Floor.JSON()).Raw("refresh", d.acquired.RefreshJSON()).Raw("warnings", warnings.JSON(list)).
		Bool("baselineReset", d.baseline == nil).Raw("diff", j.Compact(d.diff)).Raw("state", j.Compact(d.target)).Bytes()
}

// check reads a new record back as the next command will read it.
func check(data []byte, sequence int64, config *adapter.Config, target *j.Value) error {
	if len(data) > j.StateEvent.Bytes {
		return fail(reply.OutboxNotConsumed, "record-serialize-failed", target)
	}
	record, err := records.Read(data, sequence)
	if err != nil {
		return fail(reply.Compute, "payload-build-failed", target)
	}
	switch err := config.Admit(record.State); {
	case errors.Is(err, adapter.ErrRejected):
		return fail(reply.Compute, "payload-build-failed", target)
	case err != nil:
		return fail(reply.Compute, reply.ValidatorFailed, target)
	}
	return nil
}

func commitReason(err error) string {
	var failure *nativefs.StageError
	if errors.As(err, &failure) && failure.Stage == nativefs.StageCommit {
		return "record-commit-failed"
	}
	return "record-temp-write-failed"
}
