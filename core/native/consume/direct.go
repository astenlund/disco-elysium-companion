package consume

import (
	"companion-core/adapter"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/outbox"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/warnings"
)

// Change is what the direct route receives.
type Change struct {
	Diff *j.Value
	// State is the digest that the diff leads to.
	State *j.Value
	// Consumed means that State is now the baseline. If it is false, the same change can be consumed again.
	Consumed bool
	// Reason tells why the baseline was not written or, for a consumed change, why the cache was not. It is empty for a
	// complete success.
	Reason string
}

// Class returns the outcome class of the change.
func (c *Change) Class() string {
	switch {
	case !c.Consumed:
		return reply.ResetNotConsumed
	case c.Reason != "":
		return reply.ResetConsumed
	}
	return reply.Success
}

// Direct consumes the change for the direct route. It fails with a Failure while the baseline is untouched. If emit is
// not nil, it gets the diff before the baseline moves, so a change that could not be written is not lost.
func Direct(store state.Store, config *adapter.Config, floor *digests.Identity, sink *warnings.Sink, emit func(diff []byte) error) (*Change, error) {
	release, err := lock(store)
	if err != nil {
		return nil, err
	}
	defer release()
	if err := outbox.RequireOwner(store, reply.OwnerBridge); err != nil {
		return nil, wrap(err)
	}
	pair, err := freeze(store, config, floor)
	if err != nil {
		return nil, err
	}
	if emit != nil {
		// The envelope of a turn reports a reset in a member of its own, so only a bare diff needs the warning.
		switch {
		case pair.baseline != nil:
		case pair.baselineStatus == state.Absent:
			sink.Add(warnings.BaselineAbsent, "")
		default:
			sink.Add(warnings.BaselineInvalid, "")
		}
	}
	diff, err := config.Diff(pair.baseline, pair.target, sink)
	if err != nil {
		return nil, fail(reply.Compute, "diff-compute-failed", pair.target)
	}
	if emit != nil && emit(j.Compact(diff)) != nil {
		return nil, fail(reply.Emit, reply.StdoutFailed, nil)
	}
	change := &Change{Diff: diff, State: pair.target}
	if err := store.WriteBaseline(pair.target); err != nil {
		change.Reason = state.FailureReason("baseline", err)
		return change, nil
	}
	change.Consumed = true
	change.Reason = refreshCache(store, config, pair.target, sink, sink)
	return change, nil
}
