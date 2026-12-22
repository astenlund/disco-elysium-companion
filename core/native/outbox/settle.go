package outbox

import (
	"errors"
	"io"

	j "companion-core/jsondoc"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/warnings"
)

// Delivery is the runtime's proof that it stored a record.
type Delivery struct {
	LogicalID    string
	Sequence     int64
	RecordSHA256 string
	JournalID    string
	EventID      string
}

// SettledJSON returns the result as the settlement command prints it.
func SettledJSON(outcome, logicalID string) []byte {
	return j.NewObject().String("outcome", outcome).String("logicalOutboxId", logicalID).Bytes()
}

// Settle records the delivery of the oldest pending record and removes the record. It returns reply.Settled, or
// reply.AlreadySettled for a repeated call. An error is a reply.Failure.
func Settle(store state.Store, delivery Delivery, operational *warnings.Sink) (string, error) {
	lease, err := lockConsume(store)
	if err != nil {
		return "", err
	}
	defer lease.Close()
	if err := RequireOwner(store, reply.OwnerRuntime); err != nil {
		return "", err
	}
	o, err := Open(store, operational, nil)
	if err != nil {
		return "", err
	}
	for index, item := range o.pending {
		if item.record.LogicalID != delivery.LogicalID {
			continue
		}
		switch {
		case item.sha256 != delivery.RecordSHA256:
			return "", failed(reply.SettlementClass, "settlement-hash-mismatch")
		case index > 0:
			return "", failed(reply.SettlementClass, "settlement-out-of-order")
		}
		o.ledger.settle(item, delivered, delivery.JournalID, delivery.EventID)
		if o.writeLedger(o.ledger) != nil {
			return "", failedOutbox("outbox-write-failed")
		}
		o.remove(item.name)
		return reply.Settled, nil
	}
	return o.ledger.settlementOf(delivery)
}

// settlementOf explains a delivery of a record that is not pending.
func (l *ledger) settlementOf(delivery Delivery) (string, error) {
	// A refused record can have a tombstone without an identifier, but the same bytes at the same sequence prove that it is
	// the same record.
	if stone := l.find(delivery.Sequence); stone != nil && stone.outcome == quarantined && stone.recordSHA256 == delivery.RecordSHA256 {
		return "", failed(reply.SettlementClass, "settlement-quarantined")
	}
	for _, stone := range l.settled {
		if stone.logicalID != delivery.LogicalID {
			continue
		}
		if stone.outcome == delivered && stone.recordSHA256 == delivery.RecordSHA256 && stone.journalID == delivery.JournalID && stone.eventID == delivery.EventID {
			return reply.AlreadySettled, nil
		}
		return "", failed(reply.SettlementClass, "settlement-conflict")
	}
	return "", failed(reply.SettlementClass, "settlement-unknown")
}

func lockConsume(store state.Store) (io.Closer, error) {
	lease, err := store.LockConsume()
	if errors.Is(err, state.ErrBusy) {
		return nil, failed(reply.Busy, reply.LockTimeout)
	}
	if err != nil {
		return nil, failed(reply.Lock, reply.LockOpenFailed)
	}
	return lease, nil
}
