// Package consume hands the change between the baseline and the current digest to its consumer, and then makes the current
// digest the baseline. The direct route gets the change itself, and the runtime gets a durable record of it.
package consume

import (
	"errors"

	"companion-core/adapter"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/warnings"
)

// Acquisition says how the current digest was brought up to date before it is consumed.
type Acquisition struct {
	// Floor is the newest save that was seen. The current digest must not be older.
	Floor digests.Identity
	// Attempts is how often a save was processed, and Committed whether that changed the current digest.
	Attempts  int
	Committed bool
}

// RefreshJSON returns the attempts as an object.
func (a Acquisition) RefreshJSON() []byte {
	return j.NewObject().Bool("attempted", a.Attempts > 0).Bool("commitObserved", a.Committed).Int("attempts", int64(a.Attempts)).Bytes()
}

// Failure is why nothing was consumed. Target is the digest that would have been consumed, or nil if the failure came
// before one was admitted.
type Failure struct {
	reply.Failure
	Target *j.Value
}

// Retryable reports a failure that another look at the saves can resolve.
func (f *Failure) Retryable() bool { return f.Class == reply.Freshness || f.Class == reply.StaleTarget }

func fail(class, reason string, target *j.Value) *Failure {
	return &Failure{Failure: reply.Failure{Class: class, Reason: reason}, Target: target}
}

// wrap turns a reply.Failure of the outbox into a Failure without a target.
func wrap(err error) error {
	var failure *reply.Failure
	if errors.As(err, &failure) {
		return fail(failure.Class, failure.Reason, nil)
	}
	return err
}

func lock(store state.Store) (release func(), err error) {
	lease, err := store.LockConsume()
	if errors.Is(err, state.ErrBusy) {
		return nil, fail(reply.Busy, reply.LockTimeout, nil)
	}
	if err != nil {
		return nil, fail(reply.Lock, reply.LockOpenFailed, nil)
	}
	return func() { _ = lease.Close() }, nil
}

// frozen is the pair of digests that one consumption works on. The baseline is nil without a usable one, and
// baselineStatus then tells whether it is absent or invalid.
type frozen struct {
	target         *j.Value
	baseline       *j.Value
	baselineStatus state.Status
}

// freeze reads and admits both digests. The caller holds the consume lock. Without a floor every current digest is new
// enough.
func freeze(store state.Store, config *adapter.Config, floor *digests.Identity) (frozen, error) {
	current := store.ReadCurrent(config)
	switch current.Status {
	case state.Valid:
	case state.ValidatorFailed:
		return frozen{}, fail(reply.Compute, reply.ValidatorFailed, nil)
	default:
		return frozen{}, fail(reply.Freshness, current.Reason, nil)
	}
	target := current.Document
	identity := digests.IdentityOf(target.Get("source"))
	if floor != nil {
		switch order, comparable := identity.Compare(*floor); {
		case !comparable:
			return frozen{}, fail(reply.Freshness, "target-identity-invalid", nil)
		case order < 0:
			return frozen{}, fail(reply.Freshness, "target-below-floor", nil)
		}
	}
	baseline := store.ReadBaseline()
	if baseline.Status == state.Unreadable {
		return frozen{}, fail(reply.Compute, "baseline-read-failed", target)
	}
	if baseline.Status != state.Valid {
		return frozen{target: target, baselineStatus: baseline.Status}, nil
	}
	switch err := config.Admit(baseline.Document); {
	case errors.Is(err, adapter.ErrRejected):
		return frozen{target: target, baselineStatus: state.Invalid}, nil
	case err != nil:
		return frozen{}, fail(reply.Compute, reply.ValidatorFailed, target)
	}
	if identity.Precedes(digests.IdentityOf(baseline.Document.Get("source"))) {
		return frozen{}, fail(reply.StaleTarget, "target-precedes-baseline", target)
	}
	return frozen{target: target, baseline: baseline.Document}, nil
}

// refreshCache replaces the cached diff with the one from the new baseline to the present current digest. It adds
// CacheFallback to the sink and writes an empty diff if there is no usable current digest. It returns why it failed, or an
// empty text.
func refreshCache(store state.Store, config *adapter.Config, baseline *j.Value, diffs, fallback *warnings.Sink) (reason string) {
	current := store.ReadCurrent(config)
	var diff *j.Value
	var err error
	switch current.Status {
	case state.Valid:
		diff, err = config.Diff(baseline, current.Document, diffs)
	case state.Absent, state.Invalid, state.Stale:
		fallback.Add(warnings.CacheFallback, "")
		diff, err = config.Diff(nil, baseline, diffs)
	default:
		return "cache-target-invalid"
	}
	if err != nil {
		return "cache-compare-failed"
	}
	if err := store.WriteCache(diff); err != nil {
		return state.FailureReason("cache", err)
	}
	return ""
}
