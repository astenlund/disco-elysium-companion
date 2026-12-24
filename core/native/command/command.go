// Package command implements the command line of the core. Every command reads its options, enters the state unless
// maintenance is active, and reports a failure in the words of its protocol on stderr with exit code 1.
package command

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"

	"companion-core/adapter"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/options"
	"companion-core/state"
	"companion-core/warnings"
)

const (
	rootOption    = "CompanionRoot"
	adapterOption = "Adapter"
)

// command is one subcommand. An error that its run function returns becomes the last line on stderr, except errPrinted.
type command struct {
	name     string
	values   []string
	switches []string
	run      func(*invocation) error
}

var commands = []command{
	{name: "turn-context", values: []string{adapterOption}, run: turnContext},
	{name: "update", values: []string{adapterOption}, run: update},
	{name: "diff", values: []string{adapterOption}, switches: []string{"Peek"}, run: diff},
	{name: "last-eventful-span", values: []string{adapterOption, "MaxSaves", "MaxAgeHours"}, run: lastEventfulSpan},
	{name: "watch", values: []string{adapterOption, "IntervalSeconds"}, run: watch},
	{name: "publish", values: []string{adapterOption, "Principal", "RepairOperationId"}, switches: []string{"RequireRecord", "Resync"}, run: publish},
	{name: "settle", values: []string{"LogicalOutboxId", "RecordSha256", "JournalId", "EventId"}, run: settle},
	{name: "consumer", values: []string{"Owner"}, switches: []string{"DeliveryConfirmed", "AbandonUndelivered"}, run: consumer},
}

// invocation is one run of a command.
type invocation struct {
	ctx            context.Context
	options        options.Set
	root           string
	stdout, stderr io.Writer
}

// errPrinted is a failure that the command has already printed.
var errPrinted = errors.New("the failure is already printed")

// line is a failure that is already in the form in which the command prints it.
type line string

func (l line) Error() string { return string(l) }

// Run runs a command line and returns the exit code. The default root is the companion root of a command that names none.
func Run(ctx context.Context, arguments []string, defaultRoot string, stdout, stderr io.Writer) int {
	switch err := run(ctx, arguments, defaultRoot, stdout, stderr); err {
	case nil:
		return 0
	case errPrinted:
	default:
		// Nothing can report a failure to write to stderr. The exit code still tells about the failed command.
		_, _ = io.WriteString(stderr, strings.TrimSuffix(err.Error(), "\n")+"\n")
	}
	return 1
}

func run(ctx context.Context, arguments []string, defaultRoot string, stdout, stderr io.Writer) error {
	if len(arguments) == 0 {
		return usage()
	}
	index := slices.IndexFunc(commands, func(c command) bool { return c.name == arguments[0] })
	if index < 0 {
		return usage()
	}
	selected := commands[index]
	given, err := options.Parse(arguments[1:], append([]string{rootOption}, selected.values...), selected.switches)
	if err != nil {
		return fmt.Errorf("companion-core %s: %w", selected.name, err)
	}
	root, ok := given.Lookup(rootOption)
	if !ok {
		root = defaultRoot
	}
	return selected.run(&invocation{ctx: ctx, options: given, root: root, stdout: stdout, stderr: stderr})
}

func usage() error {
	names := make([]string, len(commands))
	for index, command := range commands {
		names[index] = command.name
	}
	return fmt.Errorf("usage: companion-core <%s> [options]", strings.Join(names, "|"))
}

// rootIsComplete reports that the given root is a complete path of an existing folder.
func (i *invocation) rootIsComplete() bool {
	return nativefs.IsFullyQualified(i.root) && nativefs.IsDirectory(i.root)
}

// enter opens the state of the companion root. The error is state.ErrMaintenance. The returned function lets maintenance
// start again.
func (i *invocation) enter() (state.Store, func(), error) {
	root, err := nativefs.FullPath(i.root)
	if err != nil {
		return state.Store{}, nil, state.ErrMaintenance
	}
	store := state.At(root)
	lease, err := store.Enter()
	if err != nil {
		return state.Store{}, nil, err
	}
	return store, func() { _ = lease.Close() }, nil
}

// adapterName returns the name that the command line gave, or the empty name if it gave none. An empty name on the command
// line is an error, because it must not select the only adapter by accident.
func (i *invocation) adapterName() (string, error) {
	name, given := i.options.Lookup(adapterOption)
	if given && name == "" {
		return "", adapter.ResolutionFailed
	}
	return name, nil
}

// resolve reads the complete configuration of the adapter. An interrupt does not end it, because its callers report every
// failure as a wrong configuration. The operation that follows notices the interrupt.
func (i *invocation) resolve(store state.Store) (*adapter.Config, error) {
	name, err := i.adapterName()
	if err != nil {
		return nil, err
	}
	return adapter.Resolve(context.WithoutCancel(i.ctx), store.Root(), name)
}

// emit writes a finished document to stdout.
func (i *invocation) emit(document []byte) error {
	_, err := i.stdout.Write(document)
	return err
}

func (i *invocation) warn(prefix string, list []warnings.Warning, withDetail bool) {
	for _, warning := range list {
		text := prefix + warning.Code
		if withDetail && warning.Detail != "" {
			text += ": " + warning.Detail
		}
		_, _ = io.WriteString(i.stderr, text+"\n")
	}
}

// isToken reports text that the core's documents accept as an opaque token.
func isToken(text string) bool {
	_, err := j.Token(textValue(text))
	return err == nil
}

func textValue(text string) *j.Value { return &j.Value{Kind: j.String, Str: text} }

// as returns the error in a chain that has the given type.
func as[T error](err error) (T, bool) {
	var found T
	ok := errors.As(err, &found)
	return found, ok
}
