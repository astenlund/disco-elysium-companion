package turn

import (
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"companion-core/consume"
	"companion-core/nativefs"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/stubadapter"
	"companion-core/warnings"
)

// countTries counts how often a command takes the consume lock until the returned function is called. It calls
// afterFirst, while the lock is free, when the first try has ended. The digest under test must have the verdict "slow",
// because the validation then keeps the lock, and the time between two tries, much longer than this function looks away.
func countTries(t *testing.T, root *stubadapter.Root, afterFirst func()) (tries func() int) {
	t.Helper()
	stop, count := make(chan struct{}), make(chan int, 1)
	go func() {
		seen, busy := 0, false
		for {
			lease, err := nativefs.Hold(root.File("state/consume.lock"))
			switch {
			case err == nil:
				if busy && seen == 1 {
					afterFirst()
				}
				busy = false
				_ = lease.Close()
			case nativefs.IsSharingViolation(err) && !busy:
				busy = true
				seen++
			}
			select {
			case <-stop:
				count <- seen
				return
			case <-time.After(time.Millisecond):
			}
		}
	}()
	return func() int {
		close(stop)
		return <-count
	}
}

func TestAChangeThatWasNotConsumedIsTriedOnceMore(t *testing.T) {
	const firstRecord = "state/outbox/event-0000000000000001.json"
	sink := func() *warnings.Sink { return warnings.NewSink(warnings.TurnOperational) }
	for name, command := range map[string]struct {
		// block makes the write of the change fail until the returned function is called.
		block func(t *testing.T, root *stubadapter.Root) (unblock func())
		run   func(t *testing.T, root *stubadapter.Root, emit func([]byte) error) error
		class string
	}{
		"turn-context": {
			block: func(t *testing.T, root *stubadapter.Root) func() {
				held, err := nativefs.HoldForReading(root.File("state/baseline.json"))
				if err != nil {
					t.Fatal(err)
				}
				return func() { _ = held.Close() }
			},
			run: func(t *testing.T, root *stubadapter.Root, emit func([]byte) error) error {
				return Context(t.Context(), state.At(root.Path), root.Config(), sink(), emit)
			},
			class: reply.ResetNotConsumed,
		},
		"publish": {
			block: func(t *testing.T, root *stubadapter.Root) func() {
				root.Write("state/consumer.json", `{"consumerVersion":1,"owner":"runtime","changedAt":"2020-01-01T00:00:00.0000000Z"}`)
				if err := os.MkdirAll(root.File(firstRecord), 0o777); err != nil {
					t.Fatal(err)
				}
				return func() { _ = os.Remove(root.File(firstRecord)) }
			},
			run: func(t *testing.T, root *stubadapter.Root, emit func([]byte) error) error {
				return Publish(t.Context(), state.At(root.Path), root.Config(), consume.Request{Principal: "p"}, sink(), emit)
			},
			class: reply.OutboxNotConsumed,
		},
	} {
		for _, passes := range []bool{true, false} {
			title := name + " fails twice"
			if passes {
				title = name + " fails once"
			}
			t.Run(title, func(t *testing.T) {
				// Arrange
				root := stubadapter.NewRoot(t)
				root.Save("saves/s-a.zip", 0)
				ignore := func([]byte) error { return nil }
				if err := Context(t.Context(), state.At(root.Path), root.Config(), sink(), ignore); err != nil {
					t.Fatal(err)
				}
				root.Save("saves/s-b.zip", 5, stubadapter.Clues(2), stubadapter.Verdict("slow"))
				unblock := command.block(t, root)
				t.Cleanup(unblock)
				root.Save("next", 6, stubadapter.Clues(3), stubadapter.Verdict("slow"))
				afterFirst := func() {}
				if passes {
					afterFirst = func() {
						// The game writes another save between the two tries.
						if err := os.Rename(root.File("next"), root.File("saves/s-c.zip")); err != nil {
							t.Error(err)
						}
						unblock()
					}
				}
				var emitted []string
				tries := countTries(t, root, afterFirst)

				// Act
				err := command.run(t, root, func(document []byte) error { emitted = append(emitted, string(document)); return nil })

				// Assert
				if count := tries(); count != 2 {
					t.Errorf("the command tried %d times", count)
				}
				if passes {
					if err != nil || len(emitted) != 1 || !strings.Contains(emitted[0], `"s-c.zip"`) || strings.Contains(emitted[0], `"s-b.zip"`) {
						t.Errorf("the second try gives %v and the documents %q", err, emitted)
					}
				} else if failure := expect(t, err, command.class, reasonOf(command.class), false); len(emitted) != 0 || failure.Consumption != reply.NotConsumed {
					t.Errorf("the documents %q were printed, and the change is %s", emitted, failure.Consumption)
				}
			})
		}
	}
}

func reasonOf(class string) string {
	if class == reply.OutboxNotConsumed {
		return "record-commit-failed"
	}
	return "baseline-replace-failed"
}

func TestANewerSaveIsProcessedAlsoAfterAProcessingThatFailedAfterItsCommit(t *testing.T) {
	for name, test := range map[string]struct{ blocked, warning string }{
		"nothing":         {},
		"the cache":       {"state/diff-since-last-read.json", warnings.CacheDegraded},
		"the bookkeeping": {"state/last-processed.json", warnings.BookkeepingDegraded},
	} {
		t.Run(name, func(t *testing.T) {
			// Arrange
			root := stubadapter.NewRoot(t)
			root.Save("prepared", 5)
			root.Save("saves/s-a.zip", 0, stubadapter.During("prepared", "saves/s-b.zip"))
			if test.blocked != "" {
				if err := os.MkdirAll(root.File(test.blocked), 0o777); err != nil {
					t.Fatal(err)
				}
			}
			a := attemptOn(t, t.Context(), root)
			stages := 0

			// Act
			err := a.run(func(consume.Acquisition) error { stages++; return nil })

			// Assert
			if err != nil || stages != 1 || a.processed != 2 || a.floor.SaveFile != "s-b.zip" {
				t.Errorf("the attempt gives %v after %d processed saves and %d stages", err, a.processed, stages)
			}
			if warned := slices.ContainsFunc(a.warnings.List(), func(w warnings.Warning) bool { return w.Code == test.warning }); warned != (test.warning != "") {
				t.Errorf("the warnings are %v", a.warnings.List())
			}
		})
	}
}
