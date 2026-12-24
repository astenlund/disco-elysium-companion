package consume

import (
	"errors"
	"os"
	"slices"
	"strings"
	"testing"

	"companion-core/adapter"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/paritytest"
	"companion-core/pipeline"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/stubadapter"
	"companion-core/warnings"
)

func TestMain(m *testing.M) {
	stubadapter.ServeIfAsked()
	os.Exit(m.Run())
}

// prepared is a root whose current digest describes its only save.
type prepared struct {
	t      *testing.T
	root   *stubadapter.Root
	store  state.Store
	config *adapter.Config
	target *j.Value
}

func prepare(t *testing.T) *prepared {
	t.Helper()
	root := stubadapter.NewRoot(t)
	root.Save("saves/s-a.zip", 5)
	p := &prepared{t: t, root: root, store: state.At(root.Path), config: root.Config()}
	if err := p.store.Prepare(); err != nil {
		t.Fatal(err)
	}
	saves, err := pipeline.Saves(p.config)
	if err != nil {
		t.Fatal(err)
	}
	outcome, err := pipeline.Process(t.Context(), p.store, p.config, saves[0], warnings.NewSink(warnings.Cycle))
	if err != nil || outcome.Failure != nil {
		t.Fatalf("the outcome is %+v, %v", outcome, err)
	}
	p.target = p.store.ReadCurrent(p.config).Document
	return p
}

// digest returns the current digest with changes.
func (p *prepared) digest(changes ...paritytest.Change) string {
	p.t.Helper()
	return string(paritytest.Build(p.t, p.target.Raw, changes))
}

func (p *prepared) floor() digests.Identity { return digests.IdentityOf(p.target.Get("source")) }

func (p *prepared) remove(name string) {
	p.t.Helper()
	if err := os.RemoveAll(p.root.File(name)); err != nil {
		p.t.Fatal(err)
	}
}

func (p *prepared) folder(name string) {
	p.t.Helper()
	p.remove(name)
	if err := os.MkdirAll(p.root.File(name), 0o777); err != nil {
		p.t.Fatal(err)
	}
}

func expect(t *testing.T, err error, class, reason string, again bool) *Failure {
	t.Helper()
	var failure *Failure
	if !errors.As(err, &failure) || failure.Class != class || failure.Reason != reason || failure.Retryable() != again {
		t.Fatalf("the failure is %v instead of %s: %s", err, class, reason)
	}
	return failure
}

const (
	current  = "state/current.json"
	baseline = "state/baseline.json"
)

func TestNothingIsConsumedWithoutAUsableTarget(t *testing.T) {
	later := func(p *prepared) *digests.Identity {
		floor := p.floor()
		floor.SavedAt = "2020-01-01T11:00:00.0000000Z"
		return &floor
	}
	for name, test := range map[string]struct {
		change        func(p *prepared)
		floor         func(p *prepared) *digests.Identity
		class, reason string
		again         bool
	}{
		"absent":              {change: func(p *prepared) { p.remove(current) }, class: reply.Freshness, reason: "target-missing", again: true},
		"damaged":             {change: func(p *prepared) { p.root.Write(current, "{") }, class: reply.Freshness, reason: "target-invalid", again: true},
		"too long":            {change: func(p *prepared) { p.root.Write(current, strings.Repeat(" ", j.Digest.Bytes+1)) }, class: reply.Freshness, reason: "target-invalid", again: true},
		"unreadable":          {change: func(p *prepared) { p.folder(current) }, class: reply.Freshness, reason: "target-unreadable", again: true},
		"of another adapter":  {change: func(p *prepared) { p.root.Write(current, p.digest(paritytest.Set("/adapterVersion", "3"))) }, class: reply.Freshness, reason: "target-adapter-stale", again: true},
		"of another game":     {change: func(p *prepared) { p.root.Write(current, p.digest(paritytest.Set("/game", `"Stubgame"`))) }, class: reply.Freshness, reason: "target-game-mismatch", again: true},
		"rejected":            {change: func(p *prepared) { p.root.Write(current, p.digest(stubadapter.Verdict("rejected"))) }, class: reply.Freshness, reason: "target-invalid", again: true},
		"undecided":           {change: func(p *prepared) { p.root.Write(current, p.digest(stubadapter.Verdict("undecided"))) }, class: reply.Compute, reason: reply.ValidatorFailed},
		"below the floor":     {floor: later, class: reply.Freshness, reason: "target-below-floor", again: true},
		"of another domain":   {floor: func(p *prepared) *digests.Identity { return &digests.Identity{DomainID: strings.Repeat("0", 64)} }, class: reply.Freshness, reason: "target-identity-invalid", again: true},
		"unreadable baseline": {change: func(p *prepared) { p.folder(baseline) }, class: reply.Compute, reason: "baseline-read-failed"},
		"undecided baseline":  {change: func(p *prepared) { p.root.Write(baseline, p.digest(stubadapter.Verdict("undecided"))) }, class: reply.Compute, reason: reply.ValidatorFailed},
		"older than baseline": {change: func(p *prepared) {
			p.root.Write(baseline, p.digest(paritytest.Set("/source/savedAt", `"2020-01-01T11:00:00.0000000Z"`)))
		}, class: reply.StaleTarget, reason: "target-precedes-baseline", again: true},
		"another domain below": {change: func(p *prepared) {
			p.root.Write(current, p.digest(paritytest.Set("/source/domainId", `"`+strings.Repeat("0", 64)+`"`)))
		}, class: reply.Freshness, reason: "target-domain-mismatch", again: true},
	} {
		t.Run(name, func(t *testing.T) {
			// Arrange
			p := prepare(t)
			if test.change != nil {
				test.change(p)
			}
			var floor *digests.Identity
			if test.floor != nil {
				floor = test.floor(p)
			}
			before, _ := os.ReadFile(p.root.File(baseline))

			// Act
			_, err := Direct(p.store, p.config, floor, warnings.NewSink(warnings.TurnAttempt), nil)

			// Assert
			expect(t, err, test.class, test.reason, test.again)
			if after, _ := os.ReadFile(p.root.File(baseline)); string(after) != string(before) {
				t.Error("the baseline changed")
			}
		})
	}
}

func TestAnUnusableBaselineStartsFromAReset(t *testing.T) {
	for name, test := range map[string]struct {
		content func(p *prepared) string
		code    string
	}{
		"absent":   {nil, warnings.BaselineAbsent},
		"damaged":  {func(*prepared) string { return "" }, warnings.BaselineInvalid},
		"rejected": {func(p *prepared) string { return p.digest(stubadapter.Verdict("rejected")) }, warnings.BaselineInvalid},
	} {
		t.Run(name, func(t *testing.T) {
			p := prepare(t)
			if test.content != nil {
				p.root.Write(baseline, test.content(p))
			}
			sink := warnings.NewSink(warnings.Diff)
			var emitted []byte

			change, err := Direct(p.store, p.config, nil, sink, func(diff []byte) error { emitted = diff; return nil })

			if err != nil || change.Class() != reply.Success || change.Diff.Get("baselineGeneratedAt").Kind != j.Null || len(emitted) == 0 {
				t.Fatalf("the change is %+v, %v", change, err)
			}
			if list := sink.List(); len(list) != 1 || list[0].Code != test.code {
				t.Errorf("the warnings are %v", list)
			}
			if !j.DeepEquals(p.store.ReadBaseline().Document, p.target) {
				t.Error("the target is not the baseline")
			}
		})
	}
}

func TestADiffThatCannotBeWrittenIsNotConsumed(t *testing.T) {
	p := prepare(t)
	_, err := Direct(p.store, p.config, nil, warnings.NewSink(warnings.Diff), func([]byte) error { return errors.New("no reader") })
	expect(t, err, reply.Emit, reply.StdoutFailed, false)
	if p.store.ReadBaseline().Status != state.Absent {
		t.Error("the baseline was written")
	}
}

func TestTheCacheFollowsTheCurrentDigestOfItsOwnMoment(t *testing.T) {
	for name, test := range map[string]struct {
		change   func(p *prepared)
		reason   string
		fallback bool
	}{
		"same":      {change: func(*prepared) {}},
		"absent":    {change: func(p *prepared) { p.remove(current) }, fallback: true},
		"damaged":   {change: func(p *prepared) { p.root.Write(current, "{") }, fallback: true},
		"stale":     {change: func(p *prepared) { p.root.Write(current, p.digest(paritytest.Set("/adapterVersion", "3"))) }, fallback: true},
		"undecided": {change: func(p *prepared) { p.root.Write(current, p.digest(stubadapter.Verdict("undecided"))) }, reason: "cache-target-invalid"},
		"incomparable": {change: func(p *prepared) {
			p.root.Write(current, p.digest(paritytest.Set("/character/money/currency", `"shell"`)))
		}, reason: "cache-compare-failed"},
		"no place for the cache": {change: func(p *prepared) { p.folder("state/diff-since-last-read.json") }, reason: "cache-replace-failed"},
	} {
		t.Run(name, func(t *testing.T) {
			p := prepare(t)
			test.change(p)
			sink := warnings.NewSink(warnings.Diff)

			reason := refreshCache(p.store, p.config, p.target, warnings.NewSink(warnings.Diff), sink)

			if list := sink.List(); reason != test.reason || test.fallback != (len(list) == 1 && list[0].Code == warnings.CacheFallback) || !test.fallback && len(list) != 0 {
				t.Errorf("the reason is %q and the warnings are %v", reason, list)
			}
		})
	}
}

func TestAConsumptionSucceedsWhenAnotherProcessHoldsTheCurrentDigestAfterwards(t *testing.T) {
	// Arrange
	p := prepare(t)
	sink := warnings.NewSink(warnings.Diff)
	var held *os.File
	hold := func([]byte) (err error) {
		held, err = nativefs.Hold(p.root.File(current))
		return err
	}

	// Act
	change, err := Direct(p.store, p.config, nil, sink, hold)

	// Assert
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	codes := make([]string, 0, 2)
	for _, warning := range sink.List() {
		codes = append(codes, warning.Code)
	}
	if change.Class() != reply.Success || !slices.Equal(codes, []string{warnings.CacheFallback, warnings.BaselineAbsent}) {
		t.Errorf("the class is %q, the reason is %q and the warnings are %v", change.Class(), change.Reason, codes)
	}
}

func TestANewRecordIsReadBackBeforeItIsStored(t *testing.T) {
	// Arrange
	p := prepare(t)
	diff, err := p.config.Diff(nil, p.target, warnings.NewSink(warnings.TurnAttempt))
	if err != nil {
		t.Fatal(err)
	}
	sinks := Sinks{Attempt: warnings.NewSink(warnings.TurnAttempt), Operational: warnings.NewSink(warnings.TurnOperational), Receipt: warnings.NewSink(warnings.Receipt)}
	content := func(target *j.Value) []byte {
		return document{incarnationID: strings.Repeat("a", 32), sequence: 1, kind: "consumed", request: Request{Principal: "p"}, config: p.config,
			target: target, diff: diff, acquired: Acquisition{Floor: p.floor()}, sinks: sinks}.json(stubadapter.SaveTime(0))
	}
	altered := func(name string) *j.Value {
		value, err := j.Parse([]byte(p.digest(stubadapter.Verdict(name))), j.Digest)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	good := content(p.target)

	// Act and assert
	if err := check(good, 1, p.config, p.target); err != nil {
		t.Fatalf("a good record is refused: %v", err)
	}
	expect(t, check(good, 2, p.config, p.target), reply.Compute, "payload-build-failed", false)
	expect(t, check(make([]byte, j.StateEvent.Bytes+1), 1, p.config, p.target), reply.OutboxNotConsumed, "record-serialize-failed", false)
	expect(t, check(content(altered("rejected")), 1, p.config, p.target), reply.Compute, "payload-build-failed", false)
	if failure := expect(t, check(content(altered("undecided")), 1, p.config, p.target), reply.Compute, reply.ValidatorFailed, false); failure.Target != p.target {
		t.Error("the failure does not name the target")
	}
}

func TestAFailedCommitNamesItsStage(t *testing.T) {
	for stage, want := range map[string]string{nativefs.StageWrite: "record-temp-write-failed", nativefs.StageCommit: "record-commit-failed"} {
		if got := commitReason(&nativefs.StageError{Stage: stage, Err: errors.New("x")}); got != want {
			t.Errorf("%s gives %s", stage, got)
		}
	}
}
