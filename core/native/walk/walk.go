// Package walk searches older saves for the last change that was real play. It compares each save with the one before it,
// from the newest on, and stops at the first pair with a change that an idle game does not make by itself.
package walk

import (
	"context"
	"errors"
	"time"

	"companion-core/adapter"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/pipeline"
	"companion-core/state"
	"companion-core/warnings"
)

// Failure is the class of a failed walk. The command prints nothing more about it.
type Failure string

func (f Failure) Error() string { return string(f) }

// The classes. A failed dump or digest names its phase.
const (
	Config   Failure = "config"
	Unstable Failure = "unstable"
	Copy     Failure = "copy"
	Compare  Failure = "compare"
	Protocol Failure = "protocol"
	Emit     Failure = "emit"
)

// The bounds that can end a walk without a result.
const (
	boundSaves     = "saves"
	boundAge       = "age"
	boundExhausted = "exhausted"
)

// Limits bound a walk. MaxAgeHours counts back from the newest save.
type Limits struct{ MaxSaves, MaxAgeHours int64 }

// Clamped returns limits that allow at least one pair, and warns about each limit that it raised.
func (l Limits) Clamped(sink *warnings.Sink) Limits {
	if l.MaxSaves < 2 {
		l.MaxSaves = 2
		sink.Add(warnings.MaxSavesClamped, "")
	}
	if l.MaxAgeHours < 1 {
		l.MaxAgeHours = 1
		sink.Add(warnings.MaxAgeClamped, "")
	}
	return l
}

// pair is two adjacent saves and the change between them.
type pair struct {
	from, to digests.Identity
	diff     *j.Value
}

// Find walks through the saves and returns the result as the command prints it. The error is a Failure, or the reason why
// the context ended.
func Find(ctx context.Context, store state.Store, config *adapter.Config, limits Limits, sink *warnings.Sink) ([]byte, error) {
	store.ReapWork(sink)
	saves, err := pipeline.Saves(config)
	if err != nil {
		return nil, Config
	}
	walked, found, bound := 0, (*pair)(nil), boundOf(saves, 1, limits)
	// The first pair needs two saves, so the limit on saves cannot end the walk before it.
	if bound == "" {
		if err := requireStable(ctx, saves[0]); err != nil {
			return nil, err
		}
		if walked, found, bound, err = search(ctx, store, config, saves, limits, sink); err != nil {
			return nil, err
		}
	}
	document := resultOf(config, walked, found, bound)
	if _, err := j.Parse(document, j.WalkResult); err != nil {
		return nil, Protocol
	}
	return document, nil
}

func requireStable(ctx context.Context, newest pipeline.Save) error {
	stable, err := pipeline.IsStable(ctx, newest)
	switch {
	case err != nil:
		return failureOf(err)
	case !stable:
		return Unstable
	}
	return nil
}

// search compares pairs until one is eventful or a bound ends the walk. It holds at most two digests at a time.
func search(ctx context.Context, store state.Store, config *adapter.Config, saves []pipeline.Save, limits Limits, sink *warnings.Sink) (walked int, found *pair, bound string, err error) {
	digest := func(index int) (*j.Value, error) {
		document, err := pipeline.DigestSave(ctx, store, config, saves[index], pipeline.WalkWork(index), sink)
		if err != nil {
			return nil, failureOf(err)
		}
		// The order and the bounds rest on the listing, so a save that changed since then invalidates the walk.
		if digests.IdentityOf(document.Get("source")) != saves[index].Identity {
			return nil, Protocol
		}
		walked++
		return document, nil
	}
	var target *j.Value
	for index := 1; ; index++ {
		baseline, err := digest(index)
		if err != nil {
			return 0, nil, "", err
		}
		if target == nil {
			if target, err = digest(0); err != nil {
				return 0, nil, "", err
			}
		}
		diff, err := config.Diff(baseline, target, sink)
		if errors.Is(err, digests.ErrSemantics) {
			return 0, nil, "", Protocol
		}
		if err != nil {
			return 0, nil, "", Compare
		}
		if !digests.Uneventful(diff, config.Acquisition.AmbientExtraPaths) {
			return walked, &pair{from: saves[index].Identity, to: saves[index-1].Identity, diff: diff}, "", nil
		}
		if bound := boundOf(saves, index+1, limits); bound != "" {
			return walked, nil, bound, nil
		}
		target = baseline
	}
}

// boundOf names the bound that keeps the walk from the save at an index, or returns an empty text.
func boundOf(saves []pipeline.Save, index int, limits Limits) string {
	switch {
	case index >= len(saves):
		return boundExhausted
	case int64(index) >= limits.MaxSaves:
		return boundSaves
	case olderThan(saves[index].Modified, saves[0].Modified, limits.MaxAgeHours):
		return boundAge
	}
	return ""
}

// olderThan reports a time that lies more than the given hours before another. It counts in seconds, because a Duration
// cannot hold the largest limit.
func olderThan(candidate, newest time.Time, hours int64) bool {
	return time.Unix(candidate.Unix()+hours*3600, int64(candidate.Nanosecond())).Before(newest)
}

func failureOf(err error) error {
	var failure *pipeline.Failure
	if !errors.As(err, &failure) {
		return err
	}
	if failure.Phase == pipeline.PhaseSource {
		return Copy
	}
	return Failure(failure.Phase)
}

func resultOf(config *adapter.Config, walked int, found *pair, bound string) []byte {
	provenance := j.NewObject().String("game", config.Game).Int("adapterVersion", config.AdapterVersion).
		String("sourceDomainId", config.SourceDomainID).String("walkPolicyId", config.Acquisition.WalkPolicyID).Bytes()
	result := j.NewObject().Raw("provenance", provenance).Bool("found", found != nil).Int("walkedSaves", int64(walked))
	if found == nil {
		return result.String("boundHit", bound).Null("span").Null("diff").Bytes()
	}
	span := j.NewObject().Raw("from", found.from.JSON()).Raw("to", found.to.JSON()).Bytes()
	return result.Null("boundHit").Raw("span", span).Raw("diff", j.Compact(found.diff)).Bytes()
}
