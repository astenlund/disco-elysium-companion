package refresh

import (
	"context"
	"errors"
	"time"

	"companion-core/digests"
	"companion-core/pipeline"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/warnings"
)

// MinimumInterval keeps two polls far enough apart that a save that the game is still writing differs between them.
const MinimumInterval = 2 * time.Second

// Watch processes every new save until the context ends. It reports the failure and the warnings of each poll that had
// any, and then goes on, because the next poll can succeed. Of a poll that the end of the context interrupts it reports
// only the warnings. The error means that the watcher could not start, for example with an invalid configuration.
func Watch(ctx context.Context, store state.Store, adapterName string, interval time.Duration, report func(error, []warnings.Warning)) error {
	w := &watcher{refresher: refresher{store: store, adapterName: adapterName}}
	defer w.close()
	err := w.resolve(ctx)
	if ctx.Err() != nil {
		return nil
	}
	if err != nil {
		return err
	}
	sink := warnings.NewSink(warnings.Cycle)
	if err := w.prepare(sink); err != nil && ctx.Err() == nil {
		return err
	}
	report(nil, sink.List())
	for ctx.Err() == nil {
		sink := warnings.NewSink(warnings.Cycle)
		err := w.poll(ctx, sink)
		if ctx.Err() != nil {
			// The end of the watcher is no failure, but it can have left work files behind, which the warnings tell.
			err = nil
		}
		report(err, sink.List())
		select {
		case <-ctx.Done():
		case <-time.After(interval):
		}
	}
	return nil
}

type watcher struct {
	refresher
	// seen is the newest save of the previous poll. It is nil after a poll that processed a save or failed.
	seen *pipeline.Save
}

// poll processes the newest save if two polls in a row saw it unchanged and the state does not cover it yet.
func (w *watcher) poll(ctx context.Context, sink *warnings.Sink) error {
	seen := w.seen
	w.seen = nil
	if err := w.resolve(ctx); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	save, err := w.newest()
	if errors.Is(err, errNoSaves) {
		// A new game has no save yet.
		return nil
	}
	if err != nil {
		return err
	}
	if seen == nil || !seen.SameAs(save) {
		w.seen = &save
		return nil
	}
	covered, err := w.covers(save)
	if err != nil {
		return err
	}
	if covered {
		w.seen = &save
		return nil
	}
	if err := requireStable(ctx, save); err != nil {
		return err
	}
	// Another process that holds the lock is processing a save itself, so there is nothing to wait for.
	return w.process(ctx, 0, &save, sink)
}

// covers reports whether the bookkeeping names a save and the current digest is at least as new. A file that could not
// be read says nothing about the state, so it is an error.
func (w *watcher) covers(save pipeline.Save) (bool, error) {
	processed, valid, err := w.store.ReadBookkeeping()
	if err != nil {
		return false, &reply.Failure{Class: reply.Source, Reason: "bookkeeping-read-failed"}
	}
	current := w.store.ReadCurrent(w.config)
	switch current.Status {
	case state.Unreadable:
		return false, &reply.Failure{Class: reply.Freshness, Reason: current.Reason}
	case state.ValidatorFailed:
		return false, &reply.Failure{Class: reply.Compute, Reason: current.Reason}
	case state.Valid:
		return valid && processed == save.Identity && !digests.IdentityOf(current.Document.Get("source")).Precedes(save.Identity), nil
	}
	return false, nil
}
