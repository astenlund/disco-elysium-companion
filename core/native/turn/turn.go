package turn

import (
	"context"
	"errors"

	"companion-core/adapter"
	"companion-core/consume"
	j "companion-core/jsondoc"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/warnings"
)

// Context consumes the change for one turn of the direct route and emits its envelope. The error is a Failure, unless a
// step failed in a way that the diagnostic protocol does not describe.
func Context(ctx context.Context, store state.Store, config *adapter.Config, operational *warnings.Sink, emit func([]byte) error) error {
	change, document, err := prepare(ctx, store, config, operational)
	if err == nil && !change.Consumed {
		// The baseline did not move, so the same change can be consumed again, but only once.
		if err := checked(change, admitEnvelope(document, config)); err != nil {
			return err
		}
		change, document, err = prepare(ctx, store, config, operational)
	}
	if err != nil {
		return err
	}
	if !change.Consumed {
		if err := checked(change, admitEnvelope(document, config)); err != nil {
			return err
		}
		return failureOf(change, reply.ResetNotConsumed, change.Reason)
	}
	// The host relies on the state as it relies on the installed package, so the last check uses the package as it is now. The
	// change is consumed already, so an interrupt must not keep it from the host.
	present, err := config.Renew(context.WithoutCancel(ctx))
	if err != nil {
		return failureOf(change, reply.Protocol, "envelope-invalid")
	}
	defer present.Close()
	if err := checked(change, admitEnvelope(document, present)); err != nil {
		return err
	}
	if emit(document) != nil {
		return failureOf(change, reply.Delivery, reply.StdoutFailed)
	}
	return nil
}

func prepare(ctx context.Context, store state.Store, config *adapter.Config, operational *warnings.Sink) (change *consume.Change, document []byte, err error) {
	a := newAttempt(ctx, store, config, operational)
	err = a.run(func(acquired consume.Acquisition) (err error) {
		change, err = consume.Direct(store, config, &acquired.Floor, a.warnings, nil)
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	return change, envelopeOf(change, a.acquisition(), config, warnings.Sorted(a.warnings.List(), operational.List())), nil
}

// checked turns a refusal of an envelope into a Failure, because the change may already be consumed.
func checked(change *consume.Change, err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, j.ErrInvalid), errors.Is(err, adapter.ErrRejected):
		return failureOf(change, reply.Protocol, "envelope-invalid")
	}
	return failureOf(change, reply.Protocol, reply.ValidatorFailed)
}

func failureOf(change *consume.Change, class, reason string) *Failure {
	consumption := reply.NotConsumed
	if change.Consumed {
		consumption = reply.Consumed
	}
	failure := &Failure{Diagnostic: reply.Diagnostic{Class: class, Consumption: consumption, Reason: reason}}
	return failure.at(change.State)
}

// Publish stores the change as a record for the runtime and emits the receipt. The error is as for Context.
func Publish(ctx context.Context, store state.Store, config *adapter.Config, request consume.Request, operational *warnings.Sink, emit func([]byte) error) error {
	published, receipt, err := publish(ctx, store, config, request, operational)
	var failure *Failure
	if errors.As(err, &failure) && failure.Class == reply.OutboxNotConsumed {
		published, receipt, err = publish(ctx, store, config, request, operational)
	}
	if err != nil {
		return err
	}
	return hand(published, receiptOf(published, config, warnings.Sorted(operational.List(), receipt.List())), emit)
}

// hand emits the receipt of a finished publication.
func hand(published *consume.Published, document []byte, emit func([]byte) error) error {
	if !reply.Publish.Admits(document) {
		return publishedFailure(published, reply.Protocol, "receipt-invalid")
	}
	if emit(document) != nil {
		return publishedFailure(published, reply.Delivery, reply.StdoutFailed)
	}
	return nil
}

func publish(ctx context.Context, store state.Store, config *adapter.Config, request consume.Request, operational *warnings.Sink) (published *consume.Published, receipt *warnings.Sink, err error) {
	a := newAttempt(ctx, store, config, operational)
	// The warnings of a repeated try would describe a record that does not exist.
	receipt = warnings.NewSink(warnings.Receipt)
	err = a.run(func(acquired consume.Acquisition) (err error) {
		published, err = consume.Publish(store, config, acquired, request, consume.Sinks{Attempt: a.warnings, Operational: operational, Receipt: receipt})
		return err
	})
	return published, receipt, err
}

func publishedFailure(published *consume.Published, class, reason string) *Failure {
	consumption := reply.None
	if published.Outcome == reply.Committed {
		consumption = reply.Consumed
	}
	failure := &Failure{Diagnostic: reply.Diagnostic{Class: class, Consumption: consumption, Reason: reason}}
	return failure.at(published.Target)
}
