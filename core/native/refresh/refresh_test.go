package refresh

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"companion-core/nativefs"
	"companion-core/pipeline"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/stubadapter"
	"companion-core/warnings"
)

func TestMain(m *testing.M) {
	stubadapter.ServeIfAsked()
	pipeline.StabilityDelay = time.Millisecond
	state.CycleWait = time.Second
	os.Exit(m.Run())
}

// watched is a companion root with a watcher that a test polls by hand.
type watched struct {
	*watcher
	t    *testing.T
	root *stubadapter.Root
}

func watch(t *testing.T) *watched {
	t.Helper()
	root := stubadapter.NewRoot(t)
	w := &watched{watcher: &watcher{refresher: refresher{store: state.At(root.Path)}}, t: t, root: root}
	t.Cleanup(w.close)
	if err := w.prepare(warnings.NewSink(warnings.Cycle)); err != nil {
		t.Fatal(err)
	}
	return w
}

// polls polls once and requires the reason of the failure, and whether the watcher remembers the save that it saw.
func (w *watched) polls(reason string, remembers bool) {
	w.t.Helper()
	err := w.poll(w.t.Context(), warnings.NewSink(warnings.Cycle))
	var failure *reply.Failure
	got := ""
	if errors.As(err, &failure) {
		got = failure.Reason
	} else if err != nil {
		got = err.Error()
	}
	if got != reason || remembers != (w.seen != nil) {
		w.t.Errorf("the poll gives %q, and the watcher remembers %v", got, w.seen)
	}
}

func (w *watched) current() string {
	w.t.Helper()
	data, err := os.ReadFile(w.root.File("state/current.json"))
	if err != nil && !os.IsNotExist(err) {
		w.t.Fatal(err)
	}
	return string(data)
}

func (w *watched) must(err error) {
	w.t.Helper()
	if err != nil {
		w.t.Fatal(err)
	}
}

func TestTheWatcherProcessesASaveThatTwoPollsSawUnchanged(t *testing.T) {
	w := watch(t)
	w.polls("", false)

	w.root.Save("saves/s-a.zip", 0)
	w.polls("", true)
	w.root.Save("saves/s-a.zip", 1)
	w.polls("", true)
	if w.current() != "" {
		t.Error("a save that changed between two polls was processed")
	}
	w.polls("", false)
	processed := w.current()
	if processed == "" {
		t.Fatal("an unchanged save was not processed")
	}

	// The state covers the save now, so the watcher only looks.
	w.must(os.Chtimes(w.root.File("state/current.json"), stubadapter.SaveTime(0), stubadapter.SaveTime(0)))
	for range 3 {
		w.polls("", true)
	}
	if info, err := os.Stat(w.root.File("state/current.json")); err != nil || !info.ModTime().Equal(stubadapter.SaveTime(0)) {
		t.Errorf("a covered save was processed again: %v", err)
	}

	// The identity of a save is its name and its time, so the watcher does not look for other bytes. A refresh on demand
	// takes them.
	w.root.Save("saves/s-a.zip", 1, stubadapter.Clues(8))
	for range 3 {
		w.polls("", true)
	}
	if w.current() != processed {
		t.Error("a covered save with other bytes was processed again")
	}
	w.must(Once(t.Context(), w.store, "", warnings.NewSink(warnings.Cycle)))
	if replaced := w.current(); replaced == processed || !strings.Contains(replaced, `"clues":8`) {
		t.Errorf("a refresh on demand left %s", replaced)
	}
	processed = w.current()

	w.root.Save("saves/s-b.zip", 2)
	w.polls("", true)
	w.polls("", false)
	if w.current() == processed {
		t.Error("the new save was not processed")
	}
}

func TestTheWatcherRepairsWhatNoLongerCoversTheSave(t *testing.T) {
	for name, damage := range map[string]func(w *watched) error{
		"no bookkeeping":               func(w *watched) error { return os.Remove(w.root.File("state/last-processed.json")) },
		"damaged bookkeeping":          func(w *watched) error { w.root.Write("state/last-processed.json", "{"); return nil },
		"bookkeeping without identity": func(w *watched) error { w.root.Write("state/last-processed.json", "{}"); return nil },
		"no current digest":            func(w *watched) error { return os.Remove(w.root.File("state/current.json")) },
		"a damaged current digest":     func(w *watched) error { w.root.Write("state/current.json", "{"); return nil },
	} {
		t.Run(name, func(t *testing.T) {
			w := watch(t)
			w.root.Save("saves/s-a.zip", 0)
			w.polls("", true)
			w.polls("", false)
			expected := w.current()
			w.must(damage(w))

			w.polls("", true)
			w.polls("", false)

			identity, valid, err := w.store.ReadBookkeeping()
			if w.current() != expected || !valid || err != nil || identity.SaveFile != "s-a.zip" {
				t.Errorf("the state was not repaired: %v, %v, %v", identity, valid, err)
			}
			w.polls("", true)
			w.polls("", true)
		})
	}
}

func TestAnotherSaveFolderOrPatternStartsOver(t *testing.T) {
	// Only the configuration tells the saves apart, because the file has the same name, time and content.
	for name, change := range map[string]func(w *watched) map[string]any{
		"folder": func(w *watched) map[string]any {
			w.root.Save("others/s-a.zip", 0)
			return map[string]any{"saveDirectory": w.root.File("others")}
		},
		"pattern": func(*watched) map[string]any { return map[string]any{"saveGlob": "s-a.*"} },
	} {
		t.Run(name, func(t *testing.T) {
			// Arrange
			w := watch(t)
			w.root.Save("saves/s-a.zip", 0)
			w.polls("", true)
			w.polls("", false)
			w.polls("", true)
			before := w.current()

			// Act and assert
			w.root.Configure(change(w))
			w.polls("", true)
			if w.current() != before {
				t.Error("the save was processed after one look")
			}
			w.polls("", false)
			current := w.store.ReadCurrent(w.root.Config())
			if current.Status != state.Valid || w.current() == before {
				t.Errorf("the current digest does not belong to the new configuration: %s", current.Reason)
			}
		})
	}
}

func TestAPollThatFailsStartsOver(t *testing.T) {
	folder := func(name string) func(w *watched) {
		return func(w *watched) {
			w.must(os.RemoveAll(w.root.File(name)))
			w.must(os.Mkdir(w.root.File(name), 0o777))
		}
	}
	for name, test := range map[string]struct {
		change func(w *watched)
		reason string
	}{
		"damaged configuration":     {func(w *watched) { w.root.Write("adapters/stub/adapter.json", "{") }, "adapter-config-invalid"},
		"unreadable bookkeeping":    {folder("state/last-processed.json"), "bookkeeping-read-failed"},
		"unreadable current digest": {folder("state/current.json"), "target-unreadable"},
		"undecided current digest": {func(w *watched) {
			w.root.Save("saves/s-a.zip", 0, stubadapter.Verdict("undecided"))
			w.root.Write("state/current.json", w.undecided())
		}, "adapter-validator-infrastructure-failed"},
		"a wrong pattern": {func(w *watched) { w.root.Configure(map[string]any{"saveGlob": "s-["}) }, "save-enumeration-failed"},
		"too many files": {func(w *watched) {
			limit := state.MaximumEntries
			w.t.Cleanup(func() { state.MaximumEntries = limit })
			state.MaximumEntries = 0
		}, "candidate-limit-exceeded"},
	} {
		t.Run(name, func(t *testing.T) {
			w := watch(t)
			w.root.Save("saves/s-a.zip", 0)
			w.polls("", true)
			w.polls("", false)
			w.polls("", true)
			w.must(os.WriteFile(w.root.File("undecided"), nil, 0o666))
			test.change(w)
			if name == "undecided current digest" {
				w.polls("", true)
			}
			w.polls(test.reason, false)
		})
	}
}

// undecided returns the current digest with a content on which the validator fails.
func (w *watched) undecided() string {
	w.t.Helper()
	const extra = `"extra":{`
	text := w.current()
	for index := 0; index+len(extra) <= len(text); index++ {
		if text[index:index+len(extra)] == extra {
			return text[:index+len(extra)] + `"verdict":"undecided",` + text[index+len(extra):]
		}
	}
	w.t.Fatal("the digest has no extra member")
	return ""
}

func TestAWatcherDoesNotWaitForABusyCycle(t *testing.T) {
	w := watch(t)
	w.root.Save("saves/s-a.zip", 0)
	held, err := w.store.LockCycle(t.Context(), 0)
	w.must(err)
	w.polls("", true)
	began := time.Now()

	w.polls("cycle-lock-timeout", false)

	if took := time.Since(began); took > state.CycleWait {
		t.Errorf("the watcher waited for %v", took)
	}
	w.must(held.Close())
	w.polls("", true)
	w.polls("", false)
	if w.current() == "" {
		t.Error("the save was not processed after the lock was free")
	}
}

func TestWhatWasReadBeforeTheLockIsReadAgainUnderIt(t *testing.T) {
	for name, test := range map[string]struct {
		change func(w *watched)
		want   error
	}{
		"another configuration": {func(w *watched) { w.root.Configure(map[string]any{"maxSourceBytes": 1000}) }, errChanged},
		"another save":          {func(w *watched) { w.root.Save("saves/s-b.zip", 5) }, errMoved},
		"no save":               {func(w *watched) { w.must(os.Remove(w.root.File("saves/s-a.zip"))) }, errNoSaves},
	} {
		t.Run(name, func(t *testing.T) {
			w := watch(t)
			w.root.Save("saves/s-a.zip", 0)
			w.must(w.resolve(t.Context()))
			save, err := w.newest()
			w.must(err)
			test.change(w)

			err = w.process(t.Context(), 0, &save, warnings.NewSink(warnings.Cycle))

			if !errors.Is(err, test.want) || w.current() != "" {
				t.Errorf("the result is %v", err)
			}
		})
	}
}

func TestASaveThatIsNotReadyIsNotProcessed(t *testing.T) {
	w := watch(t)
	w.root.Save("saves/s-a.zip", 0)
	path := w.root.File("saves/s-a.zip")
	if err := Once(stubadapter.WhileChanging(t, path), w.store, "", warnings.NewSink(warnings.Cycle)); !errors.Is(err, errUnstable) {
		t.Errorf("a save that keeps changing gives %v", err)
	}
	w.polls("", true)

	err := w.poll(stubadapter.WhenWaiting(t, func() { _ = os.Remove(path) }), warnings.NewSink(warnings.Cycle))

	var failure *reply.Failure
	if !errors.As(err, &failure) || failure.Class != reply.Source || failure.Reason != "source-vanished" || w.seen != nil {
		t.Errorf("a save that goes away gives %v, and the watcher remembers %v", err, w.seen)
	}
	if w.current() != "" {
		t.Error("the save was processed")
	}
}

func TestAWatcherGoesOnAfterAPollThatFails(t *testing.T) {
	// Arrange
	root := stubadapter.NewRoot(t)
	root.Save("saves/s-a.zip", 0)
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	started, failures := false, 0
	report := func(err error, _ []warnings.Warning) {
		var failure *reply.Failure
		switch {
		case !started:
			started = true
			root.Write("adapters/stub/adapter.json", "{")
		case errors.As(err, &failure) && failure.Class == reply.Config && failure.Reason == "adapter-config-invalid":
			failures++
			root.Configure(nil)
		case err != nil:
			t.Errorf("a poll gives %v", err)
		case nativefs.IsFile(root.File("state/last-processed.json")):
			cancel()
		}
	}

	// Act
	err := Watch(ctx, state.At(root.Path), "", 10*time.Millisecond, report)

	// Assert
	if err != nil || failures != 1 || !errors.Is(ctx.Err(), context.Canceled) {
		t.Errorf("the watcher gives %v after %d failures, and its end is %v", err, failures, ctx.Err())
	}
}

func TestAStoppedWatcherDoesNotFinishItsPause(t *testing.T) {
	root := stubadapter.NewRoot(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	ended := make(chan error, 1)
	reports := 0
	go func() {
		ended <- Watch(ctx, state.At(root.Path), "", time.Hour, func(error, []warnings.Warning) {
			if reports++; reports == 2 {
				time.AfterFunc(50*time.Millisecond, cancel)
			}
		})
	}()
	select {
	case err := <-ended:
		if err != nil || reports != 2 {
			t.Errorf("the watcher gives %v after %d reports", err, reports)
		}
	case <-time.After(30 * time.Second):
		t.Error("the watcher is still running")
	}
}

// endsAfter is a context that ends when the core has asked it a number of times whether it has ended.
type endsAfter struct {
	context.Context
	questions int
}

func (e *endsAfter) Err() error {
	if e.questions == 0 {
		return context.Canceled
	}
	e.questions--
	return nil
}

func TestAnInterruptDuringTheStartOfTheWatcherIsNoFailure(t *testing.T) {
	// The watcher asks before it reads the configuration, before it starts the validator, and before it prepares the state.
	for questions := range 4 {
		t.Run(strconv.Itoa(questions), func(t *testing.T) {
			// Arrange
			root := stubadapter.NewRoot(t)
			// A file in place of the folder makes the preparation fail.
			root.Write("state", "")
			reports := 0

			// Act
			err := Watch(&endsAfter{t.Context(), questions}, state.At(root.Path), "", 0, func(error, []warnings.Warning) { reports++ })

			// Assert
			if want := questions / 3; err != nil || reports != want {
				t.Errorf("the watcher gives %v after %d reports instead of %d", err, reports, want)
			}
		})
	}
}

func TestACancelledRefreshChangesNothing(t *testing.T) {
	w := watch(t)
	w.root.Save("saves/s-a.zip", 0)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := Once(ctx, w.store, "", warnings.NewSink(warnings.Cycle)); !errors.Is(err, context.Canceled) || w.current() != "" {
		t.Errorf("the refresh gives %v", err)
	}
	reports := 0
	if err := Watch(ctx, w.store, "", 0, func(error, []warnings.Warning) { reports++ }); err != nil || reports != 0 {
		t.Errorf("the watcher gives %v after %d reports", err, reports)
	}
}

func TestAWatcherThatIsStoppedStillReportsTheFilesItLeft(t *testing.T) {
	// Arrange
	root := stubadapter.NewRoot(t)
	root.Write("prepared", "")
	root.Save("saves/s-a.zip", 0, stubadapter.During("prepared", "dumping"), stubadapter.Fault("dump-hang"))
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	held := make(chan error, 1)
	go func() {
		for !nativefs.IsFile(root.File("dumping")) && ctx.Err() == nil {
			time.Sleep(time.Millisecond)
		}
		copies, err := filepath.Glob(root.File(".tmp/work-cycle-*-save.zip"))
		if err == nil && len(copies) != 1 {
			err = errors.New("there is not one copy of the save")
		}
		if err == nil {
			// Another program, such as a virus scanner, reads the copy when the user stops the watcher.
			var file *os.File
			if file, err = nativefs.HoldForReading(copies[0]); err == nil {
				t.Cleanup(func() { _ = file.Close() })
			}
		}
		cancel()
		held <- err
	}()
	var failures []error
	var codes []string

	// Act
	err := Watch(ctx, state.At(root.Path), "", 0, func(err error, list []warnings.Warning) {
		if err != nil {
			failures = append(failures, err)
		}
		for _, warning := range list {
			codes = append(codes, warning.Code)
		}
	})

	// Assert
	if holdErr := <-held; err != nil || holdErr != nil {
		t.Fatalf("the watcher gives %v, and the copy was not held: %v", err, holdErr)
	}
	if len(failures) != 0 || !slices.Equal(codes, []string{warnings.CleanupDegraded}) {
		t.Errorf("the failures are %v and the warnings are %v", failures, codes)
	}
}

func TestAStateFolderThatCannotExistEndsTheCommand(t *testing.T) {
	root := stubadapter.NewRoot(t)
	root.Write("state", "a file")
	want := &reply.Failure{Class: reply.Source, Reason: "state-setup-failed"}
	for name, err := range map[string]error{
		"update": Once(t.Context(), state.At(root.Path), "", warnings.NewSink(warnings.Cycle)),
		"watch":  Watch(t.Context(), state.At(root.Path), "", 0, func(error, []warnings.Warning) {}),
	} {
		var failure *reply.Failure
		if !errors.As(err, &failure) || *failure != *want {
			t.Errorf("%s gives %v", name, err)
		}
	}
}
