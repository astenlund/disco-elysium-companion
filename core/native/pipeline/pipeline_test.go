package pipeline

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"companion-core/adapter"
	"companion-core/nativefs"
	"companion-core/paritytest"
	"companion-core/state"
	"companion-core/stubadapter"
	"companion-core/warnings"
)

func TestMain(m *testing.M) {
	stubadapter.ServeIfAsked()
	StabilityDelay = time.Millisecond
	os.Exit(m.Run())
}

func shortenDelay(t *testing.T, delay time.Duration) {
	t.Helper()
	previous := StabilityDelay
	StabilityDelay = delay
	t.Cleanup(func() { StabilityDelay = previous })
}

func expectFailure(t *testing.T, err error, phase, reason string, again bool) {
	t.Helper()
	var failure *Failure
	if !errors.As(err, &failure) || failure.Phase != phase || failure.Reason != reason || failure.Retryable() != again {
		t.Errorf("the failure is %v instead of %s: %s", err, phase, reason)
	}
}

func saveFile(t *testing.T, content []byte) Save {
	t.Helper()
	path := filepath.Join(t.TempDir(), "s-a.zip")
	if err := os.WriteFile(path, content, 0o666); err != nil {
		t.Fatal(err)
	}
	save, err := observe(path, "domain")
	if err != nil {
		t.Fatal(err)
	}
	return save
}

func TestStabilityNeedsTwoEqualObservations(t *testing.T) {
	t.Run("a finished save", func(t *testing.T) {
		if stable, err := IsStable(t.Context(), saveFile(t, []byte("x"))); !stable || err != nil {
			t.Errorf("stable = %v, %v", stable, err)
		}
	})
	t.Run("a save that keeps changing", func(t *testing.T) {
		save := saveFile(t, []byte("x"))

		stable, err := IsStable(stubadapter.WhileChanging(t, save.Path), save)

		if stable || err != nil {
			t.Errorf("stable = %v, %v", stable, err)
		}
	})
	t.Run("an absent save", func(t *testing.T) {
		save := saveFile(t, nil)
		save.Path += ".absent"
		_, err := IsStable(t.Context(), save)
		expectFailure(t, err, PhaseSource, "source-vanished", true)
	})
	t.Run("a save that goes away", func(t *testing.T) {
		save := saveFile(t, nil)
		_, err := IsStable(stubadapter.WhenWaiting(t, func() { _ = os.Remove(save.Path) }), save)
		expectFailure(t, err, PhaseSource, "source-vanished", true)
	})
	t.Run("a save that cannot be examined", func(t *testing.T) {
		save := saveFile(t, nil)
		save.Path = filepath.Join(filepath.Dir(save.Path), "a<b")
		_, err := IsStable(t.Context(), save)
		expectFailure(t, err, PhaseSource, "source-unreadable", false)
	})
	t.Run("a cancelled wait", func(t *testing.T) {
		save := saveFile(t, nil)
		shortenDelay(t, time.Minute)
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if stable, err := IsStable(ctx, save); stable || !errors.Is(err, context.Canceled) {
			t.Errorf("stable = %v, %v", stable, err)
		}
	})
}

func TestACopyIsRefusedUnlessTheSaveHeldStill(t *testing.T) {
	target := func(t *testing.T) *adapter.SaveCopy {
		return &adapter.SaveCopy{Path: filepath.Join(t.TempDir(), "copy.zip")}
	}
	t.Run("a save at the limit", func(t *testing.T) {
		save, copied := saveFile(t, []byte("four")), target(t)
		if err := copySave(t.Context(), copied, save, 4); err != nil {
			t.Fatal(err)
		}
		if data, err := os.ReadFile(copied.Path); err != nil || string(data) != "four" || copied.Length != 4 || copied.Identity != save.Identity {
			t.Errorf("the copy is %+v with %q, %v", copied, data, err)
		}
	})
	t.Run("a save past the limit", func(t *testing.T) {
		copied := target(t)
		expectFailure(t, copySave(t.Context(), copied, saveFile(t, []byte("fours")), 4), PhaseSource, "source-size-limit-exceeded", false)
		if nativefs.IsFile(copied.Path) {
			t.Error("a save past the limit was copied")
		}
	})
	t.Run("a save that grows past the limit", func(t *testing.T) {
		if _, err := copyFile(t.Context(), target(t).Path, saveFile(t, []byte("fours")).Path, 4); !errors.Is(err, errLimit) {
			t.Errorf("the copy gives %v", err)
		}
	})
	t.Run("an absent save", func(t *testing.T) {
		save := saveFile(t, nil)
		save.Path += ".absent"
		expectFailure(t, copySave(t.Context(), target(t), save, 4), PhaseSource, "source-vanished", true)
	})
	t.Run("a save that another process keeps for itself", func(t *testing.T) {
		save := saveFile(t, []byte("four"))
		held, err := nativefs.HoldExisting(save.Path)
		if err != nil {
			t.Fatal(err)
		}
		defer held.Close()
		expectFailure(t, copySave(t.Context(), target(t), save, 4), PhaseSource, "source-unreadable", false)
	})
	t.Run("a target that exists", func(t *testing.T) {
		copied := target(t)
		if err := os.WriteFile(copied.Path, nil, 0o666); err != nil {
			t.Fatal(err)
		}
		expectFailure(t, copySave(t.Context(), copied, saveFile(t, []byte("four")), 4), PhaseSource, "source-unreadable", false)
	})
	t.Run("a save that changes", func(t *testing.T) {
		// The game rewrites the save for as long as the test tries to copy it.
		versions := [][]byte{bytes.Repeat([]byte("a"), 1<<20), bytes.Repeat([]byte("b"), 1<<20)}
		save := saveFile(t, versions[0])
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
		done := make(chan struct{})
		go func() {
			defer close(done)
			file, err := os.OpenFile(save.Path, os.O_WRONLY, 0)
			if err != nil {
				t.Error(err)
				return
			}
			defer file.Close()
			for index := 0; ctx.Err() == nil; index++ {
				_, _ = file.WriteAt(versions[index%2], 0)
			}
		}()
		defer func() { cancel(); <-done }()
		for ctx.Err() == nil {
			copied := target(t)
			err := copySave(t.Context(), copied, save, 1<<21)
			if err != nil {
				expectFailure(t, err, PhaseSource, "source-changed", true)
				return
			}
		}
		t.Error("no copy noticed that the save changed")
	})
}

func TestTheNewestSaveComesFirst(t *testing.T) {
	// Arrange
	root := stubadapter.NewRoot(t)
	config := root.Config()
	root.Save("saves/s-a.zip", 5)
	root.Save("saves/s-B.zip", 7)
	root.Save("saves/s-b.zip.zip", 7)
	root.Save("saves/s-c.zip", 6)
	root.Save("saves/other.zip", 9)
	if err := os.Mkdir(root.File("saves/s-folder.zip"), 0o777); err != nil {
		t.Fatal(err)
	}

	// Act
	saves, err := Saves(config)

	// Assert
	var names []string
	for _, save := range saves {
		names = append(names, save.Identity.SaveFile)
	}
	want := []string{"s-b.zip.zip", "s-B.zip", "s-c.zip", "s-a.zip"}
	if err != nil || len(names) != len(want) {
		t.Fatalf("the saves are %q, %v", names, err)
	}
	for index := range want {
		if names[index] != want[index] {
			t.Fatalf("the saves are %q", names)
		}
	}
}

func TestASaveGlobIgnoresLetterCase(t *testing.T) {
	// Arrange
	small, capital := string(rune(0xe5)), string(rune(0xc5))
	// One letter that has a title case besides its upper and lower case.
	digraph, title := string(rune(0x1c4)), string(rune(0x1c5))
	// A letter that needs two UTF-16 units.
	smallLong, capitalLong := string(rune(0x10428)), string(rune(0x10400))
	names := []string{"s-a1.zip", "s-[x].zip", "S-B1.ZIP", "s-c-.zip", "t.zip", "s-" + small + ".zip", "s-" + digraph + ".zip", "t-" + smallLong + ".zip"}
	for pattern, want := range map[string][]string{
		"S-*.ZIP":                   {"s-a1.zip", "s-[x].zip", "S-B1.ZIP", "s-c-.zip", "s-" + small + ".zip", "s-" + digraph + ".zip"},
		"s-[a-b]1.zip":              {"s-a1.zip", "S-B1.ZIP"},
		"s-[A-B]1.zip":              {"s-a1.zip", "S-B1.ZIP"},
		"s-??.zip":                  {"s-a1.zip", "S-B1.ZIP", "s-c-.zip"},
		"s-[ab]?.zip":               {"s-a1.zip", "S-B1.ZIP"},
		"S-`[X`].zip":               {"s-[x].zip"},
		"s-" + capital + ".zip":     {"s-" + small + ".zip"},
		"s-[" + capital + "].zip":   {"s-" + small + ".zip"},
		"s-[c-d]1.zip":              nil,
		"s-" + title + ".zip":       {"s-" + digraph + ".zip"},
		"t-" + capitalLong + ".zip": {"t-" + smallLong + ".zip"},
	} {
		t.Run(pattern, func(t *testing.T) {
			// Act
			parsed, err := parseGlob(pattern)
			if err != nil {
				t.Fatal(err)
			}
			var matched []string
			for _, name := range names {
				if parsed.matches(name) {
					matched = append(matched, name)
				}
			}

			// Assert
			if !slices.Equal(matched, want) {
				t.Errorf("the glob matches %q", matched)
			}
		})
	}
}

func TestAnOvercrowdedSaveFolderIsRefusedAsAWhole(t *testing.T) {
	root := stubadapter.NewRoot(t)
	config := root.Config()
	limit := state.MaximumEntries
	t.Cleanup(func() { state.MaximumEntries = limit })
	state.MaximumEntries = 2
	root.Save("saves/s-a.zip", 0)
	root.Save("saves/other.zip", 0)
	if saves, err := Saves(config); err != nil || len(saves) != 1 {
		t.Errorf("a folder at the limit gives %v, %v", saves, err)
	}
	root.Save("saves/another.zip", 0)
	if _, err := Saves(config); !errors.Is(err, ErrTooManyCandidates) {
		t.Errorf("a folder past the limit gives %v", err)
	}
	if err := os.RemoveAll(root.File("saves")); err != nil {
		t.Fatal(err)
	}
	if _, err := Saves(config); err == nil || errors.Is(err, ErrTooManyCandidates) {
		t.Errorf("an absent folder gives %v", err)
	}
}

// cycle processes the newest save of a root.
func cycle(t *testing.T, ctx context.Context, root *stubadapter.Root, config *adapter.Config) (Outcome, []warnings.Warning, error) {
	t.Helper()
	store := state.At(root.Path)
	if err := store.Prepare(); err != nil {
		t.Fatal(err)
	}
	saves, err := Saves(config)
	if err != nil || len(saves) == 0 {
		t.Fatalf("saves = %v, %v", saves, err)
	}
	sink := warnings.NewSink(warnings.Cycle)
	outcome, err := Process(ctx, store, config, saves[0], sink)
	return outcome, sink.List(), err
}

func TestACancelledCycleLeavesTheStateAsItWas(t *testing.T) {
	root := stubadapter.NewRoot(t)
	config := root.Config()
	root.Save("saves/s-a.zip", 0)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()

	outcome, _, err := cycle(t, ctx, root, config)

	if !errors.Is(err, context.Canceled) || outcome.Committed {
		t.Errorf("the outcome is %+v, %v", outcome, err)
	}
	for _, folder := range []string{"state", ".tmp"} {
		if entries, err := os.ReadDir(root.File(folder)); err != nil || len(entries) != 0 {
			t.Errorf("%s holds %v, %v", folder, entries, err)
		}
	}
}

// endsAt is a context that ends when a file appears, as if the user stopped the command at that moment.
type endsAt struct {
	context.Context
	file string
}

func (e endsAt) Err() error {
	if nativefs.IsFile(e.file) {
		return context.Canceled
	}
	return e.Context.Err()
}

func TestACancelledCycleKeepsWhatItWroteAndWritesNothingMore(t *testing.T) {
	const current, cache, bookkeeping = "state/current.json", "state/diff-since-last-read.json", "state/last-processed.json"
	for _, test := range []struct {
		after string
		want  []string
	}{{current, []string{current}}, {cache, []string{current, cache}}} {
		t.Run(test.after, func(t *testing.T) {
			root := stubadapter.NewRoot(t)
			config := root.Config()
			root.Save("saves/s-a.zip", 0)

			outcome, _, err := cycle(t, endsAt{t.Context(), root.File(test.after)}, root, config)

			if !errors.Is(err, context.Canceled) || outcome != (Outcome{}) {
				t.Errorf("the outcome is %+v, %v", outcome, err)
			}
			var written []string
			for _, name := range []string{current, cache, bookkeeping} {
				if nativefs.IsFile(root.File(name)) {
					written = append(written, name)
				}
			}
			if !slices.Equal(written, test.want) {
				t.Errorf("the cycle wrote %v", written)
			}
			if entries, err := os.ReadDir(root.File(".tmp")); err != nil || len(entries) != 0 {
				t.Errorf("the work files are %v, %v", entries, err)
			}

			// The next run writes the rest.
			outcome, _, err = cycle(t, t.Context(), root, config)
			if _, valid, _ := state.At(root.Path).ReadBookkeeping(); err != nil || outcome.Failure != nil || !valid {
				t.Errorf("the next outcome is %+v, %v", outcome, err)
			}
		})
	}
}

func TestACancelledCopyStopsBetweenTwoChunks(t *testing.T) {
	const size = 1 << 20
	copied, save := &adapter.SaveCopy{Path: filepath.Join(t.TempDir(), "copy.zip")}, saveFile(t, make([]byte, size))

	err := copySave(endsAt{t.Context(), copied.Path}, copied, save, size)

	if !errors.Is(err, context.Canceled) {
		t.Errorf("the copy gives %v", err)
	}
	if info, err := os.Stat(copied.Path); err != nil || info.Size() == size {
		t.Errorf("the save was copied to its end: %v", err)
	}
}

// onCall is a context that acts when its error is asked for the last of the calls that are left. It never acts if no calls
// were left at the start, so that left then tells how many calls were made, as a negative number.
type onCall struct {
	context.Context
	left   int
	action func()
}

func (o *onCall) Err() error {
	if o.left--; o.left == 0 {
		o.action()
	}
	return o.Context.Err()
}

func TestASaveThatGrowsPastTheLimitAfterItsCopyIsTooLarge(t *testing.T) {
	// Arrange
	const size = 1000
	count := &onCall{Context: t.Context()}
	first := &adapter.SaveCopy{Path: filepath.Join(t.TempDir(), "copy.zip")}
	if err := copySave(count, first, saveFile(t, make([]byte, size)), size); err != nil {
		t.Fatal(err)
	}
	save := saveFile(t, make([]byte, size))
	grow := func() {
		if err := os.WriteFile(save.Path, make([]byte, size+1), 0o666); err != nil {
			t.Error(err)
		}
	}
	// The last question about the end comes between the last read of the save and the last look at its size.
	ctx := &onCall{Context: t.Context(), left: -count.left, action: grow}

	// Act
	err := copySave(ctx, &adapter.SaveCopy{Path: filepath.Join(t.TempDir(), "copy.zip")}, save, size)

	// Assert
	var failure *Failure
	if !errors.As(err, &failure) || failure.Phase != PhaseSource || failure.Reason != "source-size-limit-exceeded" {
		t.Errorf("the copy gives %v", err)
	}
}

func TestAnUnreadableBaselineOnlyGivesAWarning(t *testing.T) {
	root := stubadapter.NewRoot(t)
	config := root.Config()
	root.Save("saves/s-a.zip", 0)
	if err := os.MkdirAll(root.File("state/baseline.json"), 0o777); err != nil {
		t.Fatal(err)
	}

	outcome, list, err := cycle(t, t.Context(), root, config)

	if err != nil || !outcome.Committed || outcome.Failure != nil {
		t.Errorf("the outcome is %+v, %v", outcome, err)
	}
	if len(list) != 1 || list[0].Code != warnings.BaselineUnreadable {
		t.Errorf("the warnings are %v", list)
	}
}

func TestTheCachedDiffNeedsABaselineOfTheSameConfiguration(t *testing.T) {
	for name, change := range map[string]paritytest.Change{
		"another schema":    paritytest.Set("/schemaVersion", "1"),
		"another adapter":   paritytest.Set("/adapterVersion", "1"),
		"another game":      paritytest.Set("/game", `"other"`),
		"another folder":    paritytest.Set("/source/domainId", `"`+strings.Repeat("a", 64)+`"`),
		"a rejected digest": stubadapter.Verdict("rejected"),
	} {
		t.Run(name, func(t *testing.T) {
			// Arrange
			root, config := withBaseline(t, change)

			// Act
			outcome, list, err := cycle(t, t.Context(), root, config)

			// Assert
			if err != nil || !outcome.Committed || outcome.Failure != nil {
				t.Fatalf("the outcome is %+v, %v", outcome, err)
			}
			if len(list) != 1 || list[0].Code != warnings.BaselineInvalid {
				t.Errorf("the warnings are %v", list)
			}
			cache, err := os.ReadFile(root.File("state/diff-since-last-read.json"))
			if err != nil || !bytes.Contains(cache, []byte(`"hasChanges":false`)) || !bytes.Contains(cache, []byte(`"baselineGeneratedAt":null`)) {
				t.Errorf("the cached diff is %s, %v", cache, err)
			}
		})
	}
}

func TestABaselineThatNobodyCanJudgeLeavesTheCachedDiffAsItWas(t *testing.T) {
	// Arrange
	root, config := withBaseline(t, stubadapter.Verdict("undecided"))
	const cache = "state/diff-since-last-read.json"
	before, err := os.ReadFile(root.File(cache))
	if err != nil {
		t.Fatal(err)
	}

	// Act
	outcome, _, err := cycle(t, t.Context(), root, config)

	// Assert
	if err != nil || !outcome.Committed {
		t.Fatalf("the outcome is %+v, %v", outcome, err)
	}
	expectFailure(t, outcome.Failure, PhaseCache, "adapter-validator-infrastructure-failed", false)
	if after, err := os.ReadFile(root.File(cache)); err != nil || !bytes.Equal(after, before) {
		t.Errorf("the cached diff changed: %v", err)
	}
}

// withBaseline returns a root whose baseline is a changed copy of the current digest, and which has a newer save.
func withBaseline(t *testing.T, change paritytest.Change) (*stubadapter.Root, *adapter.Config) {
	t.Helper()
	root := stubadapter.NewRoot(t)
	config := root.Config()
	root.Save("saves/s-a.zip", 0)
	if _, _, err := cycle(t, t.Context(), root, config); err != nil {
		t.Fatal(err)
	}
	current, err := os.ReadFile(root.File("state/current.json"))
	if err != nil {
		t.Fatal(err)
	}
	root.Write("state/baseline.json", string(paritytest.Build(t, current, []paritytest.Change{change})))
	root.Save("saves/s-b.zip", 5, stubadapter.Clues(2))
	return root, config
}

func TestACurrentDigestThatNobodyCanJudgeIsNotReplaced(t *testing.T) {
	const current = "state/current.json"
	for name, damage := range map[string]func(root *stubadapter.Root, digest string) error{
		"a folder": func(root *stubadapter.Root, _ string) error {
			return errors.Join(os.Remove(root.File(current)), os.Mkdir(root.File(current), 0o777))
		},
		"an undecided digest": func(root *stubadapter.Root, digest string) error {
			root.Write(current, strings.Replace(digest, `"extra":{`, `"extra":{"verdict":"undecided",`, 1))
			return nil
		},
	} {
		t.Run(name, func(t *testing.T) {
			// Arrange
			root := stubadapter.NewRoot(t)
			config := root.Config()
			root.Save("saves/s-a.zip", 0)
			if _, _, err := cycle(t, t.Context(), root, config); err != nil {
				t.Fatal(err)
			}
			digest, err := os.ReadFile(root.File(current))
			if err := errors.Join(err, damage(root, string(digest))); err != nil {
				t.Fatal(err)
			}
			before, _ := os.ReadFile(root.File(current))
			root.Save("saves/s-b.zip", 5)

			// Act
			outcome, _, err := cycle(t, t.Context(), root, config)

			// Assert
			if err != nil || outcome.Committed || outcome.Failure == nil {
				t.Fatalf("the outcome is %+v, %v", outcome, err)
			}
			expectFailure(t, outcome.Failure, PhaseCommit, "current-read-failed", false)
			if after, _ := os.ReadFile(root.File(current)); !bytes.Equal(after, before) || name == "a folder" != nativefs.IsDirectory(root.File(current)) {
				t.Error("the current digest changed")
			}
		})
	}
}

func TestOnlyACurrentDigestThatIsReplacedCountsAsHealed(t *testing.T) {
	const current = "state/current.json"
	for name, c := range map[string]struct {
		damage func(root *stubadapter.Root, digest []byte) error
		healed bool
	}{
		"no digest": {func(root *stubadapter.Root, _ []byte) error { return os.Remove(root.File(current)) }, false},
		"a damaged digest": {func(root *stubadapter.Root, _ []byte) error {
			root.Write(current, "{")
			return nil
		}, true},
		"a stale digest": {func(root *stubadapter.Root, digest []byte) error {
			root.Write(current, string(paritytest.Build(t, digest, []paritytest.Change{paritytest.Set("/adapterVersion", "1")})))
			return nil
		}, true},
	} {
		t.Run(name, func(t *testing.T) {
			// Arrange
			root := stubadapter.NewRoot(t)
			config := root.Config()
			root.Save("saves/s-a.zip", 0)
			if _, _, err := cycle(t, t.Context(), root, config); err != nil {
				t.Fatal(err)
			}
			digest, err := os.ReadFile(root.File(current))
			if err := errors.Join(err, c.damage(root, digest)); err != nil {
				t.Fatal(err)
			}

			// Act
			outcome, list, err := cycle(t, t.Context(), root, config)

			// Assert
			if err != nil || !outcome.Committed || outcome.Failure != nil {
				t.Fatalf("the outcome is %+v, %v", outcome, err)
			}
			healed := slices.ContainsFunc(list, func(w warnings.Warning) bool { return w.Code == warnings.CurrentSelfHealed })
			if healed != c.healed {
				t.Errorf("the warnings are %v", list)
			}
		})
	}
}

func TestAWorkFileThatStaysGivesAWarning(t *testing.T) {
	sink := warnings.NewSink(warnings.Cycle)
	directory := t.TempDir()
	removeWork(filepath.Join(directory, "absent"), sink)
	if list := sink.List(); len(list) != 0 {
		t.Errorf("an absent file gives %v", list)
	}
	path := filepath.Join(directory, "work")
	held, err := nativefs.HoldNew(path)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	removeWork(path, sink)
	if list := sink.List(); len(list) != 1 || list[0].Code != warnings.CleanupDegraded {
		t.Errorf("a file that stays gives %v", list)
	}
}

func TestAWorkFolderThatCannotExistIsASourceFailure(t *testing.T) {
	root := stubadapter.NewRoot(t)
	config := root.Config()
	root.Save("saves/s-a.zip", 0)
	root.Write(".tmp", "a file")
	saves, err := Saves(config)
	if err != nil {
		t.Fatal(err)
	}
	_, err = DigestSave(t.Context(), state.At(root.Path), config, saves[0], CycleWork, warnings.NewSink(warnings.Cycle))
	expectFailure(t, err, PhaseSource, "source-unreadable", false)
}
