package command

import (
	"companion-core/consume"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/outbox"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/turn"
	"companion-core/warnings"
)

// session is a run of a command whose failures follow the diagnostic protocol.
type session struct {
	*invocation
	operation   reply.Operation
	store       state.Store
	operational *warnings.Sink
}

// refuse returns the line of a failure that consumed nothing and concerns no save.
func (s *session) refuse(class, reason string) error {
	diagnostic := reply.Diagnostic{Class: class, Consumption: reply.None, Reason: reason, Warnings: s.operational.List()}
	if class == reply.Busy || class == reply.Lock {
		diagnostic.LockStage = reply.ConsumeStage
	}
	return line(s.operation.Line(diagnostic))
}

// failed returns the line of any error of the operation. An error that the protocol does not describe leaves the outcome
// unknown.
func (s *session) failed(err error) error {
	if err == nil {
		return nil
	}
	if _, ok := as[line](err); ok {
		return err
	}
	if failure, ok := as[*reply.Failure](err); ok {
		return s.refuse(failure.Class, failure.Reason)
	}
	diagnostic := reply.Diagnostic{Class: reply.Protocol, Consumption: reply.Unknown, Reason: reply.ResultInvalid}
	if failure, ok := as[*turn.Failure](err); ok {
		diagnostic = failure.Diagnostic
		diagnostic.Warnings = s.operational.List()
	}
	return line(s.operation.Line(diagnostic))
}

// protocolCommand enters the state and runs an operation on it.
func protocolCommand(i *invocation, operation reply.Operation, run func(*session) error) error {
	s := &session{invocation: i, operation: operation, operational: warnings.NewSink(warnings.TurnOperational)}
	if !nativefs.IsFullyQualified(i.root) {
		return s.refuse(reply.Config, "companion-root-invalid")
	}
	store, leave, err := i.enter()
	if err != nil {
		return err
	}
	defer leave()
	s.store = store
	return s.failed(run(s))
}

func turnContext(i *invocation) error {
	if !i.rootIsComplete() {
		return line(reply.TurnRootLine())
	}
	return protocolCommand(i, reply.Turn, func(s *session) error {
		config, err := s.resolve(s.store)
		if err != nil {
			return s.refuse(reply.Config, err.Error())
		}
		defer config.Close()
		// Without this check, a refresh that fails would hide that the runtime owns the state. The check under the lock decides.
		if err := outbox.RequireOwner(s.store, reply.OwnerBridge); err != nil {
			return err
		}
		return turn.Context(s.ctx, s.store, config, s.operational, s.emit)
	})
}

func publish(i *invocation) error {
	return protocolCommand(i, reply.Publish, func(s *session) error {
		request, err := s.publication()
		if err != nil {
			return err
		}
		config, err := s.resolve(s.store)
		if err != nil {
			return s.refuse(reply.Config, err.Error())
		}
		defer config.Close()
		if err := outbox.RequireOwner(s.store, reply.OwnerRuntime); err != nil {
			return err
		}
		return turn.Publish(s.ctx, s.store, config, request, s.operational, s.emit)
	})
}

func (s *session) publication() (consume.Request, error) {
	request := consume.Request{Principal: s.options.Value("Principal"), RequireRecord: s.options.Switch("RequireRecord")}
	if !isToken(request.Principal) {
		return consume.Request{}, s.refuse(reply.Config, "principal-invalid")
	}
	id, given := s.options.Lookup("RepairOperationId")
	resync := s.options.Switch("Resync")
	if resync != given || resync && (request.RequireRecord || !isToken(id)) {
		return consume.Request{}, s.refuse(reply.Config, "repair-operation-invalid")
	}
	request.RepairOperationID = id
	return request, nil
}

func settle(i *invocation) error {
	return protocolCommand(i, reply.Settlement, func(s *session) error {
		delivery := outbox.Delivery{
			LogicalID:    s.options.Value("LogicalOutboxId"),
			RecordSHA256: s.options.Value("RecordSha256"),
			JournalID:    s.options.Value("JournalId"),
			EventID:      s.options.Value("EventId"),
		}
		var err error
		delivery.Sequence, err = j.LogicalSequence(textValue(delivery.LogicalID))
		if err != nil || !j.IsHex(delivery.RecordSHA256, 64) || !isToken(delivery.JournalID) || !isToken(delivery.EventID) {
			return s.refuse(reply.Config, "settlement-argument-invalid")
		}
		return s.finish(func() ([]byte, error) {
			outcome, err := outbox.Settle(s.store, delivery, s.operational)
			return outbox.SettledJSON(outcome, delivery.LogicalID), err
		})
	})
}

func consumer(i *invocation) error {
	return protocolCommand(i, reply.Consumer, func(s *session) error {
		owner := s.options.Value("Owner")
		if owner != reply.OwnerBridge && owner != reply.OwnerRuntime {
			return s.refuse(reply.Config, "owner-argument-invalid")
		}
		confirmed, abandon := s.options.Switch("DeliveryConfirmed"), s.options.Switch("AbandonUndelivered")
		if confirmed && abandon || owner == reply.OwnerRuntime && (confirmed || abandon) {
			return s.refuse(reply.Config, "release-switch-invalid")
		}
		decision := outbox.Undecided
		switch {
		case confirmed:
			decision = outbox.Confirmed
		case abandon:
			decision = outbox.Abandon
		}
		return s.finish(func() ([]byte, error) {
			switched, err := outbox.Switch(s.store, owner, decision, s.operational)
			return switched.JSON(), err
		})
	})
}

// finish runs a change of the outbox and prints its result.
func (s *session) finish(change func() ([]byte, error)) error {
	if s.store.Prepare() != nil {
		return s.refuse(reply.Lock, reply.LockOpenFailed)
	}
	document, err := change()
	if err != nil {
		return err
	}
	if s.emit(document) != nil {
		return s.refuse(reply.Delivery, reply.StdoutFailed)
	}
	return nil
}
