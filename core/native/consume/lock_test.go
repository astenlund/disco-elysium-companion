package consume

import (
	"os"
	"testing"
	"time"

	"companion-core/adapter"
	j "companion-core/jsondoc"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/stubadapter"
	"companion-core/warnings"
)

// ways are the two ways to consume a change. Each one returns the digest that it consumed.
var ways = map[string]struct {
	// marker is a consumer marker that allows this way, and other one that does not.
	marker, other string
	consume       func(p *prepared, config *adapter.Config) (*j.Value, error)
}{
	"direct": {marker: ownedBy(reply.OwnerBridge), other: ownedBy(reply.OwnerRuntime), consume: func(p *prepared, config *adapter.Config) (*j.Value, error) {
		change, err := Direct(p.store, config, nil, warnings.NewSink(warnings.TurnAttempt), nil)
		if err != nil {
			return nil, err
		}
		return change.State, nil
	}},
	"publish": {marker: ownedBy(reply.OwnerRuntime), other: ownedBy(reply.OwnerBridge), consume: func(p *prepared, config *adapter.Config) (*j.Value, error) {
		sinks := Sinks{Attempt: warnings.NewSink(warnings.TurnAttempt), Operational: warnings.NewSink(warnings.TurnOperational), Receipt: warnings.NewSink(warnings.Receipt)}
		published, err := Publish(p.store, config, Acquisition{Floor: p.floor()}, Request{Principal: "p"}, sinks)
		if err != nil {
			return nil, err
		}
		return published.Target, nil
	}},
}

const (
	consumer = "state/" + state.ConsumerFile
	outboxes = "state/outbox"
)

func ownedBy(owner string) string {
	return `{"consumerVersion":1,"owner":"` + owner + `","changedAt":"2020-01-01T00:00:00.0000000Z"}`
}

// The commands check the owner before they look at the saves, and the owner can change after that.
func TestTheOwnerIsCheckedUnderTheLock(t *testing.T) {
	for name, way := range ways {
		t.Run(name, func(t *testing.T) {
			p := prepare(t)
			for _, test := range []struct{ marker, reason string }{{way.other, "consumer-not-owner"}, {"{", "consumer-owner-invalid"}} {
				p.root.Write(consumer, test.marker)

				_, err := way.consume(p, p.config)

				expect(t, err, reply.Config, test.reason, false)
			}
			if p.store.ReadBaseline().Status != state.Absent {
				t.Error("the baseline was written")
			}
			if _, err := os.Stat(p.root.File(outboxes)); !os.IsNotExist(err) {
				t.Errorf("the outbox was touched: %v", err)
			}
			p.root.Write(consumer, way.marker)
			if _, err := way.consume(p, p.config); err != nil {
				t.Errorf("the owner is refused: %v", err)
			}
		})
	}
}

func TestTheTargetIsReadUnderTheLock(t *testing.T) {
	for name, way := range ways {
		t.Run(name, func(t *testing.T) {
			// Arrange
			p := prepare(t)
			p.root.Write(consumer, way.marker)
			held, err := p.store.LockConsume()
			if err != nil {
				t.Fatal(err)
			}
			type result struct {
				target *j.Value
				err    error
			}
			done := make(chan result, 1)

			// Act
			go func() {
				target, err := way.consume(p, p.config)
				done <- result{target, err}
			}()
			// The time lets the command reach the lock, where it waits.
			time.Sleep(200 * time.Millisecond)
			newer := p.digest(stubadapter.Clues(9))
			p.root.Write(current, newer)
			if err := held.Close(); err != nil {
				t.Fatal(err)
			}
			got := <-done

			// Assert
			if got.err != nil {
				t.Fatal(got.err)
			}
			for title, digest := range map[string]*j.Value{"consumed digest": got.target, "baseline": p.store.ReadBaseline().Document} {
				if digest == nil || digest.Get("extra").Get("case").Get("clues").Raw[0] != '9' {
					t.Errorf("the %s is not the one that was current under the lock", title)
				}
			}
		})
	}
}

func TestOfTwoConsumersTheSecondFindsNothingNew(t *testing.T) {
	p := prepare(t)
	changes := make(chan *Change, 2)
	for _, config := range []*adapter.Config{p.config, p.root.Config()} {
		go func() {
			change, err := Direct(p.store, config, nil, warnings.NewSink(warnings.TurnAttempt), nil)
			if err != nil {
				t.Error(err)
			}
			changes <- change
		}()
	}
	resets := 0
	for range 2 {
		change := <-changes
		if change == nil {
			continue
		}
		if change.Diff.Get("baselineGeneratedAt").Kind == j.Null {
			resets++
		}
	}
	if resets != 1 {
		t.Errorf("%d consumers got the change", resets)
	}
}
