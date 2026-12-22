package pipeline

import (
	"context"
	"errors"

	"companion-core/adapter"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/state"
	"companion-core/warnings"
)

// Outcome is what one run of the pipeline did to the state.
type Outcome struct {
	// Committed means that the current digest now describes the save.
	Committed bool
	// Failure is nil for a run that completed. A run can fail after it committed.
	Failure *Failure
}

// Process makes a save the current state: it writes the digest of the save, the diff from the baseline to it, and the
// bookkeeping. A current digest of a newer save stays. The caller holds the cycle lock. An error means that the context
// ended. What was written until then stays, and the next run writes the rest.
func Process(ctx context.Context, store state.Store, config *adapter.Config, save Save, sink *warnings.Sink) (Outcome, error) {
	target, err := DigestSave(ctx, store, config, save, CycleWork, sink)
	var failure *Failure
	if errors.As(err, &failure) {
		return Outcome{Failure: failure}, nil
	}
	if err == nil {
		err = ctx.Err()
	}
	if err != nil {
		return Outcome{}, err
	}
	identity := digests.IdentityOf(target.Get("source"))

	current := store.ReadCurrent(config)
	superseded := false
	switch current.Status {
	case state.Unreadable, state.ValidatorFailed:
		return Outcome{Failure: &Failure{PhaseCommit, "current-read-failed"}}, nil
	case state.Invalid, state.Stale:
		sink.Add(warnings.CurrentSelfHealed, "")
	case state.Valid:
		superseded = identity.Precedes(digests.IdentityOf(current.Document.Get("source")))
	}
	outcome := Outcome{}
	if superseded {
		sink.Add(warnings.GuardDiscarded, "")
	} else {
		if err := ctx.Err(); err != nil {
			return Outcome{}, err
		}
		if err := store.WriteCurrent(target); err != nil {
			return Outcome{Failure: &Failure{PhaseCommit, "current-write-failed"}}, nil
		}
		outcome.Committed = true
		if err := ctx.Err(); err != nil {
			return Outcome{}, err
		}
		diff, err := config.Diff(readBaseline(store, sink), target, sink)
		if err != nil {
			outcome.Failure = &Failure{PhaseCache, adapter.DiffReason(err)}
			return outcome, nil
		}
		if err := store.WriteCache(diff); err != nil {
			outcome.Failure = &Failure{PhaseCache, state.FailureReason("cache", err)}
			return outcome, nil
		}
	}
	if err := ctx.Err(); err != nil {
		return Outcome{}, err
	}
	if err := store.WriteBookkeeping(identity); err != nil {
		outcome.Failure = &Failure{PhaseBookkeeping, state.FailureReason("bookkeeping", err)}
	}
	return outcome, nil
}

func readBaseline(store state.Store, sink *warnings.Sink) *j.Value {
	baseline := store.ReadBaseline()
	switch baseline.Status {
	case state.Absent:
		sink.Add(warnings.BaselineAbsent, "")
	case state.Invalid:
		sink.Add(warnings.BaselineInvalid, "")
	case state.Unreadable:
		sink.Add(warnings.BaselineUnreadable, "")
	}
	return baseline.Document
}
