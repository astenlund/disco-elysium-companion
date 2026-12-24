// Package refresh keeps the current digest up to date without consuming anything: once on demand, or for as long as the
// watcher runs.
package refresh

import (
	"context"
	"errors"
	"time"

	"companion-core/adapter"
	"companion-core/pipeline"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/warnings"
)

var (
	errChanged  = &reply.Failure{Class: reply.Config, Reason: "adapter-config-changed"}
	errNoSaves  = &reply.Failure{Class: reply.NoSaves, Reason: "no-matching-saves"}
	errUnstable = &reply.Failure{Class: reply.Stability, Reason: "stability-exhausted"}
	errMoved    = &reply.Failure{Class: reply.Source, Reason: "source-changed"}
)

// Once processes the newest save. The error is a reply.Failure, or the reason why the context ended.
func Once(ctx context.Context, store state.Store, adapterName string, sink *warnings.Sink) error {
	r := &refresher{store: store, adapterName: adapterName}
	defer r.close()
	if err := r.resolve(ctx); err != nil {
		return err
	}
	if err := r.prepare(sink); err != nil {
		return err
	}
	return r.process(ctx, state.CycleWait, nil, sink)
}

// refresher holds the configuration that the next step works under. A renewed configuration keeps the running validator
// when it can, so a watcher starts the validator only once.
type refresher struct {
	store       state.Store
	adapterName string
	config      *adapter.Config
}

func (r *refresher) close() {
	if r.config != nil {
		r.config.Close()
	}
}

// resolve reads the configuration again. After a failure the refresher keeps the old one, but only for its validator. The
// error is a reply.Failure, or the reason why the context ended.
func (r *refresher) resolve(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var present *adapter.Config
	var err error
	if r.config == nil {
		present, err = adapter.Resolve(ctx, r.store.Root(), r.adapterName)
	} else {
		present, err = r.config.Renew(ctx)
	}
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return &reply.Failure{Class: reply.Config, Reason: err.Error()}
	}
	r.close()
	r.config = present
	return nil
}

func (r *refresher) prepare(sink *warnings.Sink) error {
	if r.store.Prepare() != nil {
		return &reply.Failure{Class: reply.Source, Reason: "state-setup-failed"}
	}
	r.store.Reap(sink)
	return nil
}

// newest returns the newest save.
func (r *refresher) newest() (pipeline.Save, error) {
	saves, err := pipeline.Saves(r.config)
	switch {
	case errors.Is(err, pipeline.ErrTooManyCandidates):
		return pipeline.Save{}, &reply.Failure{Class: reply.Source, Reason: "candidate-limit-exceeded"}
	case err != nil:
		return pipeline.Save{}, &reply.Failure{Class: reply.Source, Reason: "save-enumeration-failed"}
	case len(saves) == 0:
		return pipeline.Save{}, errNoSaves
	}
	return saves[0], nil
}

// process runs the pipeline on the newest save under the cycle lock. If a save is expected, any other one is refused.
func (r *refresher) process(ctx context.Context, wait time.Duration, expected *pipeline.Save, sink *warnings.Sink) error {
	lease, err := r.store.LockCycle(ctx, wait)
	switch {
	case errors.Is(err, state.ErrBusy):
		return &reply.Failure{Class: reply.Busy, Reason: "cycle-lock-timeout"}
	case err != nil && ctx.Err() != nil:
		return ctx.Err()
	case err != nil:
		return &reply.Failure{Class: reply.Lock, Reason: reply.LockOpenFailed}
	}
	defer lease.Close()
	// The wait for the lock can be long, so everything that was read before it is read again.
	receipt := r.config.Receipt
	if err := r.resolve(ctx); err != nil {
		return err
	}
	if r.config.Receipt != receipt {
		return errChanged
	}
	save, err := r.newest()
	if err != nil {
		return err
	}
	if expected != nil && !save.SameAs(*expected) {
		return errMoved
	}
	if err := requireStable(ctx, save); err != nil {
		return err
	}
	if err := r.prepare(sink); err != nil {
		return err
	}
	outcome, err := pipeline.Process(ctx, r.store, r.config, save, sink)
	if err == nil && outcome.Failure != nil {
		err = failureOf(outcome.Failure)
	}
	return err
}

func requireStable(ctx context.Context, save pipeline.Save) error {
	stable, err := pipeline.IsStable(ctx, save)
	if err == nil && !stable {
		err = errUnstable
	}
	return failureOf(err)
}

// failureOf turns a failure of the pipeline into a reply.Failure and keeps every other error.
func failureOf(err error) error {
	var failure *pipeline.Failure
	if errors.As(err, &failure) {
		return &reply.Failure{Class: failure.Phase, Reason: failure.Reason}
	}
	return err
}
