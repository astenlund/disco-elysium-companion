// Package turn brings the current digest up to date with the newest save and then consumes the change, either as the
// envelope of one turn of the direct route or as a record for the runtime.
package turn

import (
	"context"
	"errors"
	"os"

	"companion-core/adapter"
	"companion-core/consume"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/pipeline"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/warnings"
)

// passes is how often an attempt looks at the saves before it gives up.
const passes = 3

// Failure is the diagnostic with which an attempt ends.
type Failure struct {
	reply.Diagnostic
	// again means that another pass can resolve the failure.
	again bool
}

func (f *Failure) Error() string { return f.Class + "/" + f.Reason }

func (f *Failure) retryable(again bool) *Failure {
	f.again = again
	return f
}

// at says which digest the command worked on.
func (f *Failure) at(target *j.Value) *Failure {
	identity := digests.IdentityOf(target.Get("source"))
	f.Source, f.Generation = &identity, target.Get("generatedAt").Str
	return f
}

// attempt is one run from a look at the saves to the consumption of the change.
type attempt struct {
	ctx         context.Context
	store       state.Store
	config      *adapter.Config
	operational *warnings.Sink
	// warnings are those that the consumer of the change gets to see.
	warnings *warnings.Sink
	floor    *digests.Identity
	// processed is how often a save was processed, and committed whether that changed the current digest.
	processed int
	committed bool
	// degraded is the warning of the last processing that updated the digest but failed afterwards.
	degraded string
}

func newAttempt(ctx context.Context, store state.Store, config *adapter.Config, operational *warnings.Sink) *attempt {
	return &attempt{ctx: ctx, store: store, config: config, operational: operational, warnings: warnings.NewSink(warnings.TurnAttempt)}
}

func (a *attempt) acquisition() consume.Acquisition {
	return consume.Acquisition{Floor: *a.floor, Attempts: a.processed, Committed: a.committed}
}

// fail reports a failure about the newest save that was seen.
func (a *attempt) fail(class, reason string) *Failure {
	failure := &Failure{Diagnostic: reply.Diagnostic{Class: class, Consumption: reply.None, Reason: reason}}
	// These failures concern the installation or the whole folder, so they name no save.
	if class != reply.Config && class != reply.NoSaves {
		failure.Source = a.floor
	}
	return failure
}

// run calls stage once the current digest is at least as new as the newest save. The stage consumes the change, and a
// retryable consume.Failure starts another pass. The error is a Failure, unless a step failed in a way that the
// diagnostic protocol does not describe.
func (a *attempt) run(stage func(consume.Acquisition) error) error {
	if a.store.Prepare() != nil {
		return a.fail(reply.Source, "state-setup-failed")
	}
	a.store.Reap(a.operational)
	for pass := 1; ; pass++ {
		admitted, err := a.admit(pass)
		if err == nil {
			err = a.consumed(stage(a.acquisition()), admitted)
		}
		var failure *Failure
		if pass < passes && errors.As(err, &failure) && failure.again {
			continue
		}
		return err
	}
}

// consumed turns the error of the stage into a Failure.
func (a *attempt) consumed(err error, admitted *j.Value) error {
	var cause *consume.Failure
	if !errors.As(err, &cause) {
		return err
	}
	failure := a.fail(cause.Class, cause.Reason).retryable(cause.Retryable())
	switch cause.Class {
	case reply.Config:
		return failure
	case reply.Busy, reply.Lock:
		failure.LockStage = reply.ConsumeStage
	case reply.OutboxNotConsumed:
		failure.Consumption = reply.NotConsumed
	}
	if cause.Target != nil {
		admitted = cause.Target
	}
	return failure.at(admitted)
}

// admit returns a current digest that is at least as new as the newest save.
func (a *attempt) admit(pass int) (*j.Value, error) {
	if _, err := a.observe(); err != nil {
		return nil, err
	}
	target, err := a.readCurrent()
	if err != nil {
		return nil, err
	}
	if target.Status != state.Valid || a.isOld(target.Document) {
		switch target.Status {
		case state.Absent, state.Invalid, state.Stale:
			a.warnings.Add(warnings.CurrentSelfHealed, "")
		}
		if err := a.refresh(pass); err != nil {
			return nil, err
		}
		if target, err = a.readCurrent(); err != nil {
			return nil, err
		}
	}
	// A processing that already failed after its commit would fail in the same way again.
	again := a.degraded == ""
	if target.Status != state.Valid {
		return nil, a.fail(reply.Freshness, target.Reason).retryable(again)
	}
	if a.isOld(target.Document) {
		return nil, a.fail(reply.Freshness, "target-below-floor").retryable(again)
	}
	// The game can have written another save in the meantime.
	if _, err := a.observe(); err != nil && err.Class != reply.NoSaves {
		return nil, err
	}
	if a.isOld(target.Document) {
		failure := a.fail(reply.Freshness, "target-below-floor").retryable(again)
		failure.Generation = target.Document.Get("generatedAt").Str
		return nil, failure
	}
	if a.degraded != "" {
		a.warnings.Add(a.degraded, "")
	}
	return target.Document, nil
}

// readCurrent fails only if the adapter could not check the digest.
func (a *attempt) readCurrent() (state.Digest, error) {
	current := a.store.ReadCurrent(a.config)
	if current.Status == state.ValidatorFailed {
		return current, a.fail(reply.Compute, reply.ValidatorFailed)
	}
	return current, nil
}

func (a *attempt) isOld(digest *j.Value) bool {
	return digests.IdentityOf(digest.Get("source")).Precedes(*a.floor)
}

// observe returns the newest save and raises the floor to it. The floor never sinks, so a save that the player deletes
// does not make an older digest new enough.
func (a *attempt) observe() (pipeline.Save, *Failure) {
	saves, err := pipeline.Saves(a.config)
	switch {
	case errors.Is(err, pipeline.ErrTooManyCandidates):
		return pipeline.Save{}, a.fail(reply.Source, "candidate-limit-exceeded")
	case err != nil:
		return pipeline.Save{}, a.fail(reply.Source, "save-enumeration-failed")
	case len(saves) == 0:
		return pipeline.Save{}, a.fail(reply.NoSaves, "no-matching-saves")
	}
	if newest := saves[0].Identity; a.floor == nil || a.floor.Precedes(newest) {
		a.floor = &newest
	}
	return saves[0], nil
}

// refresh processes the newest save under the cycle lock.
func (a *attempt) refresh(pass int) error {
	lease, err := a.lockCycle()
	if err != nil {
		return err
	}
	defer lease.Close()
	unchanged, err := a.config.Unchanged()
	if err != nil {
		return err
	}
	if !unchanged {
		return a.fail(reply.Config, "adapter-config-changed")
	}
	save, failure := a.observe()
	if failure != nil {
		return failure
	}
	stable, err := pipeline.IsStable(a.ctx, save)
	if err != nil {
		return a.pipelineFailure(err)
	}
	if !stable {
		unstable := a.fail(reply.Stability, "stability-exhausted").retryable(true)
		unstable.Attempts = pass
		return unstable
	}
	sink := warnings.NewSink(warnings.Cycle)
	a.store.Reap(sink)
	outcome, err := pipeline.Process(a.ctx, a.store, a.config, save, sink)
	if err != nil {
		return err
	}
	a.processed++
	a.committed = a.committed || outcome.Committed
	a.merge(sink.List())
	a.degraded = ""
	if outcome.Failure == nil {
		return nil
	}
	switch outcome.Failure.Phase {
	case pipeline.PhaseCache:
		a.degraded = warnings.CacheDegraded
	case pipeline.PhaseBookkeeping:
		a.degraded = warnings.BookkeepingDegraded
	default:
		return a.pipelineFailure(outcome.Failure)
	}
	return nil
}

func (a *attempt) lockCycle() (*os.File, error) {
	lease, err := a.store.LockCycle(a.ctx, state.CycleWait)
	if err == nil {
		return lease, nil
	}
	if a.ctx.Err() != nil {
		return nil, a.ctx.Err()
	}
	failure := a.fail(reply.Lock, reply.LockOpenFailed)
	if errors.Is(err, state.ErrBusy) {
		failure = a.fail(reply.Busy, reply.LockTimeout)
	}
	failure.LockStage = reply.CycleStage
	return nil, failure
}

func (a *attempt) pipelineFailure(err error) error {
	var cause *pipeline.Failure
	if !errors.As(err, &cause) {
		return err
	}
	if cause.Phase == pipeline.PhaseCommit {
		return a.fail(reply.Refresh, "current-commit-failed")
	}
	return a.fail(cause.Phase, cause.Reason).retryable(cause.Retryable())
}

// merge passes the warnings of a processing on. The consumption finds out about the baseline by itself.
func (a *attempt) merge(list []warnings.Warning) {
	for _, warning := range list {
		switch warning.Code {
		case warnings.CleanupDegraded, warnings.ReaperLimitExceeded:
			a.operational.Add(warning.Code, warning.Detail)
		case warnings.BaselineAbsent, warnings.BaselineInvalid:
		default:
			a.warnings.Add(warning.Code, warning.Detail)
		}
	}
}
