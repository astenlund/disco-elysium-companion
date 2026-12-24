package turn

import (
	"context"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"companion-core/adapter"
	"companion-core/consume"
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
	pipeline.StabilityDelay = time.Millisecond
	state.CycleWait = time.Second
	os.Exit(m.Run())
}

func attemptOn(t *testing.T, ctx context.Context, root *stubadapter.Root) *attempt {
	t.Helper()
	store := state.At(root.Path)
	if err := store.Prepare(); err != nil {
		t.Fatal(err)
	}
	return newAttempt(ctx, store, root.Config(), warnings.NewSink(warnings.TurnOperational))
}

func expect(t *testing.T, err error, class, reason string, again bool) *Failure {
	t.Helper()
	var failure *Failure
	if !errors.As(err, &failure) || failure.Class != class || failure.Reason != reason || failure.again != again {
		t.Fatalf("the failure is %v instead of %s/%s", err, class, reason)
	}
	return failure
}

func TestAnAttemptLooksAtMostThreeTimes(t *testing.T) {
	for name, test := range map[string]struct {
		failure  *consume.Failure
		attempts int
	}{
		"a target that fell behind": {&consume.Failure{Failure: reply.Failure{Class: reply.Freshness, Reason: "target-below-floor"}}, 3},
		"a busy lock":               {&consume.Failure{Failure: reply.Failure{Class: reply.Busy, Reason: reply.LockTimeout}}, 1},
	} {
		t.Run(name, func(t *testing.T) {
			root := stubadapter.NewRoot(t)
			root.Save("saves/s-a.zip", 0)
			a := attemptOn(t, t.Context(), root)
			stages := 0

			err := a.run(func(consume.Acquisition) error { stages++; return test.failure })

			failure := expect(t, err, test.failure.Class, test.failure.Reason, test.attempts > 1)
			if stages != test.attempts || a.processed != 1 {
				t.Errorf("%d stages and %d processed saves", stages, a.processed)
			}
			if failure.Source == nil || failure.Source.SaveFile != "s-a.zip" || failure.Generation == "" {
				t.Errorf("the failure does not name the digest: %+v", failure.Diagnostic)
			}
			if wantsStage := test.failure.Class == reply.Busy; wantsStage != (failure.LockStage == reply.ConsumeStage) {
				t.Errorf("the lock stage is %q", failure.LockStage)
			}
		})
	}
}

func TestTheFloorNeverSinks(t *testing.T) {
	// Arrange
	root := stubadapter.NewRoot(t)
	root.Save("saves/s-a.zip", 0)
	root.Save("saves/s-b.zip", 5)
	a := attemptOn(t, t.Context(), root)
	if _, err := a.observe(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(root.File("saves/s-b.zip")); err != nil {
		t.Fatal(err)
	}

	// Act
	_, err := a.admit(1)

	// Assert
	failure := expect(t, err, reply.Freshness, "target-below-floor", true)
	if failure.Source.SaveFile != "s-b.zip" || failure.Generation != "" || a.processed != 1 {
		t.Errorf("the failure names %q and the digest %q after %d processed saves", failure.Source.SaveFile, failure.Generation, a.processed)
	}
}

func TestAFailedConsumptionNamesTheDigestThatItRead(t *testing.T) {
	other := consumedDigest(t)
	root := stubadapter.NewRoot(t)
	root.Save("saves/s-z.zip", 0)
	for expected, target := range map[string]*j.Value{"s-a.zip": other, "s-z.zip": nil} {
		cause := &consume.Failure{Failure: reply.Failure{Class: reply.Compute, Reason: "diff-compute-failed"}, Target: target}

		err := attemptOn(t, t.Context(), root).run(func(consume.Acquisition) error { return cause })

		failure := expect(t, err, reply.Compute, "diff-compute-failed", false)
		if failure.Source.SaveFile != expected || target != nil && failure.Generation != target.Get("generatedAt").Str || failure.Generation == "" {
			t.Errorf("the diagnostic is %+v instead of one about %s", failure.Diagnostic, expected)
		}
	}
}

func TestANewerDigestThatAppearedDuringTheWaitStays(t *testing.T) {
	// Arrange
	root := stubadapter.NewRoot(t)
	root.Save("saves/s-b.zip", 5)
	if _, err := attemptOn(t, t.Context(), root).admit(1); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(os.Rename(root.File("state/current.json"), root.File("newer")), os.Remove(root.File("saves/s-b.zip"))); err != nil {
		t.Fatal(err)
	}
	root.Save("saves/s-a.zip", 0)
	a := attemptOn(t, t.Context(), root)
	lease, err := a.store.LockCycle(t.Context(), 0)
	if err != nil {
		t.Fatal(err)
	}

	// Act
	done := make(chan error, 1)
	go func() { _, err := a.admit(1); done <- err }()
	time.Sleep(50 * time.Millisecond)
	moved := os.Rename(root.File("newer"), root.File("state/current.json"))
	lease.Close()
	err = <-done

	// Assert
	if err != nil || moved != nil {
		t.Fatal(err, moved)
	}
	if acquired := a.acquisition(); acquired.Attempts != 1 || acquired.Committed {
		t.Errorf("the attempt reports %+v", acquired)
	}
	if !slices.ContainsFunc(a.warnings.List(), func(w warnings.Warning) bool { return w.Code == warnings.GuardDiscarded }) {
		t.Errorf("the warnings are %v", a.warnings.List())
	}
	if current := a.store.ReadCurrent(a.config); current.Status != state.Valid || digests.IdentityOf(current.Document.Get("source")).SaveFile != "s-b.zip" {
		t.Errorf("the current digest is %+v", current)
	}
}

func TestTheSavesAreListedAgainUnderTheCycleLock(t *testing.T) {
	for name, test := range map[string]struct {
		whileWaiting func(root *stubadapter.Root) error
		class        string
		reason       string
		floor        string
	}{
		"a newer save":       {func(root *stubadapter.Root) error { root.Save("saves/s-b.zip", 5); return nil }, "", "", "s-b.zip"},
		"the save is gone":   {func(root *stubadapter.Root) error { return os.Remove(root.File("saves/s-a.zip")) }, reply.NoSaves, "no-matching-saves", "s-a.zip"},
		"the folder is gone": {func(root *stubadapter.Root) error { return os.RemoveAll(root.File("saves")) }, reply.Source, "save-enumeration-failed", "s-a.zip"},
		"too many files":     {func(root *stubadapter.Root) error { root.Write("saves/a", ""); root.Write("saves/b", ""); return nil }, reply.Source, "candidate-limit-exceeded", "s-a.zip"},
	} {
		t.Run(name, func(t *testing.T) {
			// Arrange
			root := stubadapter.NewRoot(t)
			root.Save("saves/s-a.zip", 0)
			a := attemptOn(t, t.Context(), root)
			limit := state.MaximumEntries
			t.Cleanup(func() { state.MaximumEntries = limit })
			state.MaximumEntries = 2
			if _, err := a.observe(); err != nil {
				t.Fatal(err)
			}
			lease, err := a.store.LockCycle(t.Context(), 0)
			if err != nil {
				t.Fatal(err)
			}

			// Act
			done := make(chan error, 1)
			go func() { done <- a.refresh(1) }()
			time.Sleep(50 * time.Millisecond)
			changed := test.whileWaiting(root)
			lease.Close()
			err = <-done
			if changed != nil {
				t.Fatal(changed)
			}

			// Assert
			if a.floor.SaveFile != test.floor {
				t.Errorf("the floor is %q", a.floor.SaveFile)
			}
			current := a.store.ReadCurrent(a.config)
			if test.reason != "" {
				if failure := expect(t, err, test.class, test.reason, false); (failure.Source == a.floor) != (test.class == reply.Source) || a.processed != 0 || current.Status != state.Absent {
					t.Errorf("the diagnostic is %+v after %d processed saves", failure.Diagnostic, a.processed)
				}
			} else if err != nil || current.Status != state.Valid || digests.IdentityOf(current.Document.Get("source")) != *a.floor {
				t.Errorf("the newer save was not processed: %v", err)
			}
		})
	}
}

func TestTheSavesAreListedAgainAfterTheProcessing(t *testing.T) {
	for name, test := range map[string]struct {
		during paritytest.Change
		reason string
	}{
		"the save is gone":   {stubadapter.Vanish("saves/s-a.zip"), ""},
		"the folder is gone": {stubadapter.Vanish("saves"), "save-enumeration-failed"},
		"too many files":     {stubadapter.During("prepared", "saves/another"), "candidate-limit-exceeded"},
	} {
		t.Run(name, func(t *testing.T) {
			// Arrange
			root := stubadapter.NewRoot(t)
			root.Write("prepared", "")
			root.Save("saves/s-a.zip", 0, test.during)
			a := attemptOn(t, t.Context(), root)
			limit := state.MaximumEntries
			t.Cleanup(func() { state.MaximumEntries = limit })
			state.MaximumEntries = 1

			// Act
			target, err := a.admit(1)

			// Assert
			if a.floor == nil || a.floor.SaveFile != "s-a.zip" {
				t.Fatalf("the floor is %v", a.floor)
			}
			if test.reason != "" {
				if failure := expect(t, err, reply.Source, test.reason, false); failure.Source != a.floor || failure.Generation != "" {
					t.Errorf("the diagnostic is %+v", failure.Diagnostic)
				}
			} else if err != nil || digests.IdentityOf(target.Get("source")) != *a.floor {
				t.Errorf("the target is not the processed save: %v", err)
			}
		})
	}
}

func TestAnAttemptReportsWhyItCouldNotProcessTheSave(t *testing.T) {
	t.Run("too many files", func(t *testing.T) {
		root := stubadapter.NewRoot(t)
		root.Save("saves/s-a.zip", 0)
		root.Save("saves/s-b.zip", 0)
		limit := state.MaximumEntries
		t.Cleanup(func() { state.MaximumEntries = limit })
		state.MaximumEntries = 1
		_, err := attemptOn(t, t.Context(), root).admit(1)
		expect(t, err, reply.Source, "candidate-limit-exceeded", false)
	})
	t.Run("a save that keeps changing", func(t *testing.T) {
		root := stubadapter.NewRoot(t)
		root.Save("saves/s-a.zip", 0)
		_, err := attemptOn(t, stubadapter.WhileChanging(t, root.File("saves/s-a.zip")), root).admit(2)
		if failure := expect(t, err, reply.Stability, "stability-exhausted", true); failure.Attempts != 2 {
			t.Errorf("the failure counts %d attempts", failure.Attempts)
		}
	})
	t.Run("a save that goes away", func(t *testing.T) {
		root := stubadapter.NewRoot(t)
		root.Save("saves/s-a.zip", 0)
		_, err := attemptOn(t, stubadapter.WhenWaiting(t, func() { _ = os.Remove(root.File("saves/s-a.zip")) }), root).admit(1)
		expect(t, err, reply.Source, "source-vanished", true)
	})
	t.Run("a save that another program keeps for itself", func(t *testing.T) {
		root := stubadapter.NewRoot(t)
		root.Save("saves/s-a.zip", 0)
		held, err := nativefs.Hold(root.File("saves/s-a.zip"))
		if err != nil {
			t.Fatal(err)
		}
		defer held.Close()
		_, err = attemptOn(t, t.Context(), root).admit(1)
		expect(t, err, reply.Source, "source-unreadable", false)
	})
	t.Run("a cancelled command", func(t *testing.T) {
		root := stubadapter.NewRoot(t)
		root.Save("saves/s-a.zip", 0)
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if _, err := attemptOn(t, ctx, root).admit(1); !errors.Is(err, context.Canceled) {
			t.Errorf("the failure is %v", err)
		}
	})
}

func TestATurnSaysThatItReplacedAnUnreadableDigest(t *testing.T) {
	// Arrange
	root := stubadapter.NewRoot(t)
	root.Save("saves/s-a.zip", 0)
	if _, err := attemptOn(t, t.Context(), root).admit(1); err != nil {
		t.Fatal(err)
	}
	root.Save("saves/s-b.zip", 5)
	held, err := nativefs.Hold(root.File("state/current.json"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = held.Close() })
	// The other program lets go of the file before the turn replaces it.
	a := attemptOn(t, stubadapter.WhenWaiting(t, func() { _ = held.Close() }), root)

	// Act
	digest, err := a.admit(1)

	// Assert
	if err != nil || digests.IdentityOf(digest.Get("source")).SaveFile != "s-b.zip" {
		t.Fatalf("the attempt gives %v", err)
	}
	if list := a.warnings.List(); len(list) != 1 || list[0].Code != warnings.CurrentSelfHealed {
		t.Errorf("the warnings are %v", list)
	}
}

func TestTheWarningsOfAProcessingGoWhereTheyBelong(t *testing.T) {
	root := stubadapter.NewRoot(t)
	a := attemptOn(t, t.Context(), root)
	cycle := warnings.NewSink(warnings.Cycle)
	for _, code := range []string{warnings.BaselineAbsent, warnings.BaselineInvalid, warnings.BaselineUnreadable, warnings.CleanupDegraded, warnings.GuardDiscarded} {
		cycle.Add(code, "")
	}
	cycle.Add(warnings.ReaperLimitExceeded, "tmp")

	a.merge(cycle.List())

	codes := func(list []warnings.Warning) string {
		var all []string
		for _, warning := range list {
			all = append(all, warning.Code)
		}
		return strings.Join(all, " ")
	}
	if got := codes(a.warnings.List()); got != warnings.BaselineUnreadable+" "+warnings.GuardDiscarded {
		t.Errorf("the consumer gets %s", got)
	}
	if got := codes(a.operational.List()); got != warnings.CleanupDegraded+" "+warnings.ReaperLimitExceeded {
		t.Errorf("the operator gets %s", got)
	}
}

// envelope returns a complete envelope and the configuration that admits it.
func envelope(t *testing.T) ([]byte, *adapter.Config) {
	t.Helper()
	root := stubadapter.NewRoot(t)
	root.Save("saves/s-a.zip", 5)
	var document []byte
	err := Context(t.Context(), state.At(root.Path), root.Config(), warnings.NewSink(warnings.TurnOperational), func(data []byte) error { document = data; return nil })
	if err != nil {
		t.Fatal(err)
	}
	// The command gave its validator to the configuration of its last check.
	return document, root.Config()
}

func TestAnEnvelopeThatContradictsItselfIsRefused(t *testing.T) {
	good, config := envelope(t)
	if err := admitEnvelope(good, config); err != nil {
		t.Fatalf("a good envelope is refused: %v", err)
	}
	set := paritytest.Set
	later := `"2020-01-01T11:00:00.0000000Z"`
	for _, change := range []paritytest.Change{
		set("/other", "1"),
		{Path: "/warnings"},
		set("/turnContextVersion", "1"),
		set("/adapterVersion", "3"),
		set("/game", `"another"`),
		set("/refresh/attempted", "false"),
		set("/refresh/attempts", "0"),
		set("/refresh/attempts", "4"),
		set("/warnings", `[{"code":"unknown","detail":null}]`),
		set("/warnings", "null"),
		set("/baselineReset", "false"),
		set("/baselineReset", `"true"`),
		set("/cacheDegraded", "null"),
		set("/sourceFloor/savedAt", later),
		set("/sourceFloor/domainId", `"`+strings.Repeat("0", 64)+`"`),
		set("/diff/currentGeneratedAt", later),
		set("/diff/currentSource/byteLength", "1"),
		set("/diff/hasChanges", "null"),
		set("/state/generatedAt", later),
		set("/state/adapterVersion", "3"),
		set("/state/character", "null"),
	} {
		if err := admitEnvelope(paritytest.Build(t, good, []paritytest.Change{change}), config); err == nil || errors.Is(err, adapter.ErrRejected) {
			t.Errorf("%s: the result is %v", paritytest.Describe([]paritytest.Change{change}), err)
		}
	}
	if err := admitEnvelope(paritytest.Build(t, good, []paritytest.Change{stubadapterVerdict("rejected")}), config); !errors.Is(err, adapter.ErrRejected) {
		t.Errorf("a rejected state gives %v", err)
	}
}

func stubadapterVerdict(name string) paritytest.Change {
	change := stubadapter.Verdict(name)
	change.Path = "/state" + change.Path
	return change
}

// consumedDigest returns the digest that the envelope of a turn carries.
func consumedDigest(t *testing.T) *j.Value {
	t.Helper()
	good, _ := envelope(t)
	root, err := j.Parse(good, j.TurnContext)
	if err != nil {
		t.Fatal(err)
	}
	digest, err := digests.ReadDigest(root.Get("state").Raw)
	if err != nil {
		t.Fatal(err)
	}
	return digest
}

func TestARefusedReceiptTellsWhatWasConsumed(t *testing.T) {
	target := consumedDigest(t)
	for outcome, consumption := range map[string]string{reply.Committed: reply.Consumed, reply.Unchanged: reply.None} {
		emitted := false

		err := hand(&consume.Published{Outcome: outcome, Target: target}, []byte("{}"), func([]byte) error { emitted = true; return nil })

		failure := expect(t, err, reply.Protocol, "receipt-invalid", false)
		if failure.Consumption != consumption || failure.Source == nil || failure.Source.SaveFile != "s-a.zip" || failure.Generation == "" || emitted {
			t.Errorf("%s: the diagnostic is %+v, and the receipt was emitted: %v", outcome, failure.Diagnostic, emitted)
		}
	}
}

func TestTheLastCheckOfAnEnvelopeUsesThePresentConfiguration(t *testing.T) {
	// Arrange
	root := stubadapter.NewRoot(t)
	root.Configure(map[string]any{"game": "another"})
	if err := os.Rename(root.File("adapters/stub/adapter.json"), root.File("next")); err != nil {
		t.Fatal(err)
	}
	root.Configure(nil)
	root.Save("saves/s-a.zip", 0, stubadapter.During("next", "adapters/stub/adapter.json"))
	emitted := false

	// Act
	err := Context(t.Context(), state.At(root.Path), root.Config(), warnings.NewSink(warnings.TurnOperational), func([]byte) error { emitted = true; return nil })

	// Assert
	if failure := expect(t, err, reply.Protocol, "envelope-invalid", false); failure.Consumption != reply.Consumed || failure.Source == nil || emitted {
		t.Errorf("the diagnostic is %+v, and the envelope was emitted: %v", failure.Diagnostic, emitted)
	}
}

func TestARefusedEnvelopeTellsWhatWasConsumed(t *testing.T) {
	target := consumedDigest(t)
	for _, test := range []struct {
		err      error
		consumed bool
		reason   string
		state    string
	}{
		{j.ErrInvalid, true, "envelope-invalid", reply.Consumed},
		{adapter.ErrRejected, false, "envelope-invalid", reply.NotConsumed},
		{errors.New("no answer"), true, reply.ValidatorFailed, reply.Consumed},
	} {
		failure := expect(t, checked(&consume.Change{State: target, Consumed: test.consumed}, test.err), reply.Protocol, test.reason, false)
		if failure.Consumption != test.state || failure.Source.SaveFile != "s-a.zip" {
			t.Errorf("%v: the diagnostic is %+v", test.err, failure.Diagnostic)
		}
	}
	if err := checked(nil, nil); err != nil {
		t.Errorf("an admitted envelope gives %v", err)
	}
}
