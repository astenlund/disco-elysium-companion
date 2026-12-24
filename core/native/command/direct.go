package command

import (
	"fmt"
	"io"
	"strconv"
	"time"

	"companion-core/adapter"
	"companion-core/consume"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/refresh"
	"companion-core/reply"
	"companion-core/state"
	"companion-core/walk"
	"companion-core/warnings"
)

const (
	cycleWarning = "[warning] "
	errRoot      = line("[config] invalid-companion-root")
)

func update(i *invocation) error {
	if !i.rootIsComplete() {
		return errRoot
	}
	store, leave, err := i.enter()
	if err != nil {
		return err
	}
	defer leave()
	name, err := i.adapterName()
	if err != nil {
		return bracketed(&reply.Failure{Class: reply.Config, Reason: err.Error()})
	}
	sink := warnings.NewSink(warnings.Cycle)
	err = refresh.Once(i.ctx, store, name, sink)
	i.warn(cycleWarning, sink.List(), false)
	return bracketed(err)
}

func watch(i *invocation) error {
	interval, err := i.integer("IntervalSeconds", 30)
	if err != nil {
		return err
	}
	if !i.rootIsComplete() {
		return errRoot
	}
	store, leave, err := i.enter()
	if err != nil {
		return err
	}
	defer leave()
	name, err := i.adapterName()
	if err != nil {
		return bracketed(&reply.Failure{Class: reply.Config, Reason: err.Error()})
	}
	pause := time.Duration(interval) * time.Second
	if pause < refresh.MinimumInterval {
		pause = refresh.MinimumInterval
		_, _ = fmt.Fprintf(i.stderr, "companion-core: -IntervalSeconds was raised to %d\n", pause/time.Second)
	}
	return bracketed(refresh.Watch(i.ctx, store, name, pause, func(err error, list []warnings.Warning) {
		i.warn(cycleWarning, list, false)
		if err != nil {
			_, _ = io.WriteString(i.stderr, bracketed(err).Error()+"\n")
		}
	}))
}

// bracketed returns the line of a failure in the form "[class] reason".
func bracketed(err error) error {
	if failure, ok := as[*reply.Failure](err); ok {
		return line("[" + failure.Class + "] " + failure.Reason)
	}
	return err
}

// integer returns an option with a 32-bit number.
func (i *invocation) integer(name string, otherwise int64) (int64, error) {
	text, given := i.options.Lookup(name)
	if !given {
		return otherwise, nil
	}
	value, err := strconv.ParseInt(text, 10, 32)
	if err != nil {
		return 0, fmt.Errorf("companion-core: -%s takes a whole number of at most 32 bits", name)
	}
	return value, nil
}

func lastEventfulSpan(i *invocation) error {
	limits := walk.Limits{}
	var err error
	if limits.MaxSaves, err = i.integer("MaxSaves", 8); err != nil {
		return err
	}
	if limits.MaxAgeHours, err = i.integer("MaxAgeHours", 72); err != nil {
		return err
	}
	if !i.rootIsComplete() {
		return spanFailure(walk.Config)
	}
	store, leave, err := i.enter()
	if err != nil {
		return err
	}
	defer leave()
	sink := warnings.NewSink(warnings.Walk)
	err = i.walk(store, limits.Clamped(sink), sink)
	failure, failed := as[walk.Failure](err)
	if failed {
		_, _ = fmt.Fprintln(i.stderr, spanFailure(failure))
	} else if err != nil {
		return err
	}
	if list := sink.List(); len(list) > 0 {
		_, _ = fmt.Fprintf(i.stderr, "find-span-warning: %s\n", warnings.JSON(list))
	}
	if failed {
		return errPrinted
	}
	return nil
}

func spanFailure(class walk.Failure) error { return line("find-span: [" + string(class) + "]") }

func (i *invocation) walk(store state.Store, limits walk.Limits, sink *warnings.Sink) error {
	config, err := i.resolve(store)
	if err != nil {
		return walk.Config
	}
	defer config.Close()
	document, err := walk.Find(i.ctx, store, config, limits, sink)
	if err != nil {
		return err
	}
	if i.emit(document) != nil {
		return walk.Emit
	}
	return nil
}

// diffReasons are the words of the diff command for reasons that the turn protocol names differently.
var diffReasons = map[string]string{
	reply.LockTimeout:     "consume-lock-busy",
	reply.LockOpenFailed:  "consume-lock-failed",
	"diff-compute-failed": "payload-or-diff-failed",
}

// runUpdate is the remedy for every current digest that a diff cannot use.
const runUpdate = "run companion-core update"

func diffFailure(class, reason string) error {
	if class == reply.Freshness {
		class, reason = freshnessClass(reason), runUpdate
	}
	if name, ok := diffReasons[reason]; ok {
		reason = name
	}
	return line("get-diff: [" + class + "] " + reason)
}

// freshnessClass tells a current digest that nobody can read from one of another schema, adapter, game or save folder.
func freshnessClass(reason string) string {
	switch reason {
	case "target-missing", "target-unreadable", "target-invalid":
		return "missing-current"
	}
	return "stale-current"
}

func (i *invocation) resolveForState(store state.Store) (*adapter.Config, error) {
	name, err := i.adapterName()
	if err != nil {
		return nil, err
	}
	return adapter.ResolveForState(store.Root(), name)
}

func diff(i *invocation) error {
	if !nativefs.IsFullyQualified(i.root) {
		return diffFailure(reply.Config, "companion-root-not-fully-qualified")
	}
	if !i.rootIsComplete() {
		return diffFailure(reply.Config, reply.RootInvalid)
	}
	store, leave, err := i.enter()
	if err != nil {
		return diffFailure("maintenance", "state-extraction-maintenance-active")
	}
	defer leave()
	config, err := i.resolveForState(store)
	if err != nil {
		return diffFailure(reply.Config, "adapter-configuration-invalid")
	}
	defer config.Close()
	current := store.ReadCurrent(config)
	switch current.Status {
	case state.Valid:
	case state.ValidatorFailed:
		return diffFailure(reply.Compute, reply.ValidatorFailed)
	default:
		return diffFailure(reply.Freshness, current.Reason)
	}
	sink := warnings.NewSink(warnings.Diff)
	if i.options.Switch("Peek") {
		err = i.peek(store, config, current.Document, sink)
	} else {
		err = i.consume(store, config, sink)
	}
	i.warn("get-diff: warning: ", sink.List(), true)
	if failure, ok := as[*consume.Failure](err); ok {
		return diffFailure(failure.Class, failure.Reason)
	}
	return err
}

// consume prints the change and makes its target the baseline.
func (i *invocation) consume(store state.Store, config *adapter.Config, sink *warnings.Sink) error {
	change, err := consume.Direct(store, config, nil, sink, i.emit)
	if err != nil {
		return err
	}
	if class := change.Class(); class != reply.Success {
		return diffFailure(class, change.Reason)
	}
	return nil
}

// peek prints the change without consuming it.
func (i *invocation) peek(store state.Store, config *adapter.Config, target *j.Value, sink *warnings.Sink) error {
	baseline, err := consume.BaselineFor(store, config, target)
	if err != nil {
		return err
	}
	state.WarnOfReset(baseline.Status, sink)
	change, err := config.Diff(baseline.Document, target, sink)
	if err != nil {
		return diffFailure(reply.Compute, "diff-computation-failed")
	}
	if i.emit(j.Compact(change)) != nil {
		return diffFailure(reply.Emit, reply.StdoutFailed)
	}
	return nil
}
