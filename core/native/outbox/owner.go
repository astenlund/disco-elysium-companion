package outbox

import (
	"errors"
	"io/fs"
	"time"

	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/warnings"
)

const markerVersion = 1

var errInvalidMarker = errors.New("the consumer marker is invalid")

// readOwner returns the consumer that the marker names, or reply.OwnerAbsent.
func readOwner(store state.Store) (string, error) {
	data, err := nativefs.ReadUpTo(store.Path(state.ConsumerFile), j.Config.Bytes)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return reply.OwnerAbsent, nil
	case errors.Is(err, nativefs.ErrTooLarge):
		return "", errInvalidMarker
	case err != nil:
		return "", err
	}
	root, err := j.Parse(data, j.Config)
	if err != nil {
		return "", errInvalidMarker
	}
	c := &j.Checker{}
	c.Fields(root, "consumerVersion", "owner", "changedAt")
	c.Require(c.AnyInteger(c.Property(root, "consumerVersion")) == markerVersion)
	owner := c.Choice(c.Property(root, "owner"), reply.OwnerBridge, reply.OwnerRuntime)
	c.Utc(c.Property(root, "changedAt"))
	if c.Failed() {
		return "", errInvalidMarker
	}
	return owner, nil
}

func writeOwner(store state.Store, owner string) error {
	marker := j.NewObject().Int("consumerVersion", markerVersion).String("owner", owner).String("changedAt", digests.Timestamp(time.Now())).Bytes()
	return store.WriteDocument(state.ConsumerFile, marker, j.Config)
}

// RequireOwner fails with a reply.Failure unless a role may consume changes. The bridge, which is the direct route, may do
// so while no other consumer is named and no record waits for the runtime.
func RequireOwner(store state.Store, role string) error {
	owner, err := readOwner(store)
	switch {
	case errors.Is(err, errInvalidMarker):
		return failed(reply.Config, "consumer-owner-invalid")
	case err != nil:
		return failed(reply.Config, "consumer-owner-unreadable")
	case (owner == reply.OwnerRuntime) != (role == reply.OwnerRuntime):
		return failed(reply.Config, "consumer-not-owner")
	case role == reply.OwnerRuntime:
		return nil
	}
	count, err := countRecords(store)
	if err != nil {
		return failed(reply.Config, "consumer-owner-unreadable")
	}
	if count > 0 {
		return failed(reply.Config, "consumer-outbox-pending")
	}
	return nil
}

// Decision is what a release does with the records that the runtime has not settled.
type Decision int

// The decisions.
const (
	Undecided Decision = iota
	// Confirmed says that the runtime has every record, so a pending one refuses the release.
	Confirmed
	// Abandon gives up the pending records.
	Abandon
)

// Switched is the result of a change of consumer.
type Switched struct {
	Owner           string
	PreviousOwner   string
	Changed         bool
	BaselineRemoved bool
	Abandoned       int
}

// JSON returns the result as the consumer command prints it.
func (s Switched) JSON() []byte {
	return j.NewObject().String("owner", s.Owner).String("previousOwner", s.PreviousOwner).Bool("changed", s.Changed).
		Bool("baselineRemoved", s.BaselineRemoved).Int("abandonedCount", int64(s.Abandoned)).Bytes()
}

// Switch makes a role the consumer. The runtime gives up consumption only with a decision about its records. An error is a
// reply.Failure.
func Switch(store state.Store, owner string, decision Decision, operational *warnings.Sink) (Switched, error) {
	lease, err := lockConsume(store)
	if err != nil {
		return Switched{}, err
	}
	defer lease.Close()
	previous, err := readOwner(store)
	if errors.Is(err, errInvalidMarker) {
		previous = reply.OwnerInvalid
	} else if err != nil {
		return Switched{}, failed(reply.Config, "consumer-owner-unreadable")
	}
	how := normal
	if decision == Abandon {
		how = release
	}
	o, err := reconcile(store, how, nil, operational, nil)
	if err != nil {
		return Switched{}, err
	}
	result := Switched{Owner: owner, PreviousOwner: previous, BaselineRemoved: o.baselineRemoved}
	// Records without a marker, or below a broken one, also belong to a runtime.
	releasing := previous == reply.OwnerRuntime || previous == reply.OwnerInvalid || o.hadRecords
	switch {
	case owner == reply.OwnerRuntime && previous == reply.OwnerRuntime, owner == reply.OwnerBridge && !releasing:
		return result, nil
	case owner == reply.OwnerRuntime:
	case decision == Confirmed && len(o.pending) > 0:
		return Switched{}, failed(reply.Config, "release-pending-records")
	case decision == Undecided:
		return Switched{}, failed(reply.Config, "release-decision-required")
	case decision == Abandon:
		if err := o.abandon(); err != nil {
			return Switched{}, err
		}
		result.Abandoned = len(o.pending)
	}
	if writeOwner(store, owner) != nil {
		return Switched{}, failedOutbox("outbox-write-failed")
	}
	result.Changed = true
	return result, nil
}

// abandon settles all pending records without a delivery and removes them.
func (o *Outbox) abandon() error {
	if len(o.pending) == 0 {
		return nil
	}
	for _, item := range o.pending {
		o.ledger.settle(item, abandoned, "", "")
	}
	if o.writeLedger(o.ledger) != nil {
		return failedOutbox("outbox-write-failed")
	}
	for _, item := range o.pending {
		o.remove(item.name)
	}
	return nil
}
