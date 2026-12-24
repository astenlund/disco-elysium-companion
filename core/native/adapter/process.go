package adapter

import (
	"context"
	"errors"
	"io"
	"os/exec"

	"slices"
	"strconv"

	"sync"
	"syscall"
	"time"

	"companion-core/containment"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/validation"
)

// CommandTimeout is how long a dump, a digest or a validator's answer may take. Only tests change it.
var CommandTimeout = 120 * time.Second

// createNoWindow keeps a console program from opening a window when the core itself has no console.
const createNoWindow = 0x08000000

// CommandFailure is why an adapter command gave no result, in the words of the diagnostic protocol.
type CommandFailure struct{ Reason string }

func (f *CommandFailure) Error() string { return f.Reason }

// SaveCopy names the private copy of a save, the files that the adapter's commands write, and what the core already knows about
// the save.
type SaveCopy struct {
	Path, DumpPath, DigestPath string
	Identity                   digests.Identity
	Length                     int64
	SHA256                     string
}

// Dump runs the adapter's dump command on a save.
func (c *Config) Dump(ctx context.Context, save SaveCopy) error {
	return c.run(ctx, c.Acquisition.dumpCommand, save, save.DumpPath)
}

// Digest runs the adapter's digest command on a dump.
func (c *Config) Digest(ctx context.Context, save SaveCopy) error {
	return c.run(ctx, c.Acquisition.digestCommand, save, save.DigestPath)
}

func (c *Config) run(ctx context.Context, template []string, save SaveCopy, output string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	child, err := start(expand(template, map[string]string{
		artifactRoot: c.Acquisition.artifactRoot, "save": save.Path, "dump": save.DumpPath, "digest": save.DigestPath,
		"adapterVersion": strconv.FormatInt(c.AdapterVersion, 10), "sourceDomainId": save.Identity.DomainID,
		"saveName": save.Identity.SaveFile, "savedAt": save.Identity.SavedAt,
		"sourceLength": strconv.FormatInt(save.Length, 10), "sourceSha256": save.SHA256,
	}), c.AdapterDirectory, nil)
	if err != nil {
		return &CommandFailure{Reason: "command-start-failed"}
	}
	defer child.close()
	limited, cancel := context.WithTimeout(ctx, CommandTimeout)
	defer cancel()
	stop := context.AfterFunc(limited, child.end)
	defer stop()
	err = child.command.Wait()
	var exit *exec.ExitError
	switch {
	case ctx.Err() != nil:
		return ctx.Err()
	case limited.Err() != nil:
		return &CommandFailure{Reason: "command-timeout"}
	case errors.As(err, &exit):
		return &CommandFailure{Reason: "command-exit-nonzero"}
	case err != nil:
		return &CommandFailure{Reason: "command-transport-failed"}
	case !nativefs.IsFile(output):
		return &CommandFailure{Reason: "promised-output-missing"}
	}
	return nil
}

// child is a running program that ends, with every program that it started, when the core ends.
type child struct {
	command *exec.Cmd
	job     *containment.Job
	mutex   sync.Mutex
	closed  bool
}

// start runs a command in a folder. connect may attach pipes before the program starts.
func start(arguments []string, directory string, connect func(*exec.Cmd) error) (*child, error) {
	command := exec.Command(arguments[0], arguments[1:]...)
	command.Dir = directory
	command.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	if connect != nil {
		if err := connect(command); err != nil {
			return nil, err
		}
	}
	job, err := containment.NewJob("")
	if err != nil {
		return nil, err
	}
	if err := command.Start(); err != nil {
		_ = job.Close()
		return nil, err
	}
	result := &child{command: command, job: job}
	var assignment error
	err = command.Process.WithHandle(func(handle uintptr) { assignment = contain(job, syscall.Handle(handle)) })
	if err := errors.Join(err, assignment); err != nil {
		result.close()
		return nil, err
	}
	return result, nil
}

// contain puts a started program in the job. A short program can end before that. Windows then refuses the assignment, and
// the program needs no job any more.
func contain(job *containment.Job, process syscall.Handle) error {
	err := job.Assign(process)
	if err == nil {
		return nil
	}
	if state, waitErr := syscall.WaitForSingleObject(process, 0); waitErr == nil && state == syscall.WAIT_OBJECT_0 {
		return nil
	}
	return err
}

// end stops the program. It may run beside every other method.
func (c *child) end() {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	if !c.closed {
		_ = c.job.Terminate(1)
		_ = c.command.Process.Kill()
	}
}

// close stops the program and releases what the core holds of it.
func (c *child) close() {
	c.end()
	_ = c.command.Wait()
	c.mutex.Lock()
	defer c.mutex.Unlock()
	if !c.closed {
		_ = c.job.Close()
		c.closed = true
	}
}

// ErrRejected marks a digest that breaks a rule of the core or of the adapter. Every other error of Admit means that
// nobody could decide, and it must never be treated as a rejection.
var ErrRejected = errors.New("the adapter rejects the digest")

// Admit checks that a digest belongs to this configuration and that the adapter accepts it.
func (c *Config) Admit(digest *j.Value) error {
	version, err := j.AnyInteger(digest.Get("adapterVersion"))
	if err != nil || version != c.AdapterVersion || digest.Get("game").Str != c.Game || digest.Get("source").Get("domainId").Str != c.SourceDomainID {
		return ErrRejected
	}
	if c.validator == nil {
		return errors.New("the configuration no longer has a validator")
	}
	accepted, err := c.validator.accepts(digest.Raw)
	if err == nil && !accepted {
		return ErrRejected
	}
	return err
}

// validator is the running digest validator of an installed package.
type validator struct {
	arguments []string
	directory string
	child     *child
	client    *validation.Client
	err       error
}

// runs reports whether the validator is the given command and can still answer.
func (v *validator) runs(arguments []string, directory string) bool {
	return v != nil && v.err == nil && v.directory == directory && slices.Equal(v.arguments, arguments)
}

// startValidator starts a validator and waits for its greeting. The end of the context ends the wait and the validator.
func startValidator(ctx context.Context, arguments []string, directory string) (*validator, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var toChild io.Writer
	var fromChild io.Reader
	program, err := start(arguments, directory, func(command *exec.Cmd) (err error) {
		if toChild, err = command.StdinPipe(); err != nil {
			return err
		}
		fromChild, err = command.StdoutPipe()
		return err
	})
	if err != nil {
		return nil, err
	}
	v := &validator{arguments: arguments, directory: directory, child: program}
	defer v.limit()()
	defer context.AfterFunc(ctx, program.end)()
	if v.client, err = validation.Connect(fromChild, toChild); err != nil {
		program.close()
		return nil, err
	}
	return v, nil
}

// limit ends the validator if the returned function is not called in time. A read from the validator then fails.
func (v *validator) limit() func() {
	timer := time.AfterFunc(CommandTimeout, v.child.end)
	return func() { timer.Stop() }
}

func (v *validator) accepts(digest []byte) (bool, error) {
	if v.err != nil {
		return false, v.err
	}
	defer v.limit()()
	accepted, err := v.client.Accepts(digest)
	v.err = err
	return accepted, err
}

func (v *validator) close() { v.child.close() }
