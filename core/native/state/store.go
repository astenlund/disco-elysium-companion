// Package state owns the files under state/: the current digest, the baseline that the last turn consumed, the cached
// diff between them, the bookkeeping of the last processed save, and the locks that guard them.
package state

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"companion-core/adapter"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/warnings"
)

// The files under state/.
const (
	currentFile     = "current.json"
	baselineFile    = "baseline.json"
	cacheFile       = "diff-since-last-read.json"
	bookkeepingFile = "last-processed.json"
	// ConsumerFile names the owner of consumption.
	ConsumerFile = "consumer.json"
	cycleLock    = "cycle.lock"
	consumeLock  = "consume.lock"
)

// CycleWait is how long a command waits for another process that is processing a save. Only tests change it.
var CycleWait = 300 * time.Second

const (
	// ConsumeWait is how long a command waits for another process that is consuming changes.
	ConsumeWait = 10 * time.Second
	lockPoll    = 25 * time.Millisecond
)

// Store is the state of one companion root.
type Store struct{ root string }

// At returns the state of a companion root, which must be a complete path.
func At(companionRoot string) Store { return Store{root: companionRoot} }

// Root returns the companion root.
func (s Store) Root() string { return s.root }

// Path returns the path of a file under state/.
func (s Store) Path(name string) string { return filepath.Join(s.root, "state", name) }

// WorkDirectory returns the folder for files that one run creates and removes.
func (s Store) WorkDirectory() string { return filepath.Join(s.root, ".tmp") }

// Prepare creates the folders that the core writes to.
func (s Store) Prepare() error {
	return errors.Join(os.MkdirAll(filepath.Join(s.root, "state"), 0o777), os.MkdirAll(s.WorkDirectory(), 0o777))
}

// ErrBusy reports that another process held a lock for the whole wait.
var ErrBusy = errors.New("the state lock is busy")

// LockCycle takes the lock that guards the processing of a save.
func (s Store) LockCycle(ctx context.Context, wait time.Duration) (*os.File, error) {
	return s.lock(ctx, cycleLock, wait)
}

// LockConsume takes the lock that guards the baseline, the consumer marker and the outbox.
func (s Store) LockConsume() (*os.File, error) {
	return s.lock(context.Background(), consumeLock, ConsumeWait)
}

func (s Store) lock(ctx context.Context, name string, wait time.Duration) (*os.File, error) {
	deadline := time.Now().Add(wait)
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		file, err := nativefs.Hold(s.Path(name))
		if err == nil || !nativefs.IsSharingViolation(err) {
			return file, err
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return nil, ErrBusy
		}
		time.Sleep(min(lockPoll, remaining))
	}
}

// Status is what a read of a digest found.
type Status int

// The results of a read.
const (
	Valid Status = iota
	Absent
	// Invalid is a file whose content breaks a rule.
	Invalid
	// Stale is a digest of another schema, adapter, game or save folder.
	Stale
	// Unreadable is a file that could not be read, so its content is unknown.
	Unreadable
	// ValidatorFailed means that the adapter's validator could not decide.
	ValidatorFailed
)

// Digest is the result of reading a digest. Document is set only for Valid, and Reason only for the others.
type Digest struct {
	Status   Status
	Document *j.Value
	Reason   string
}

func (s Store) readDigest(name string) Digest {
	data, err := nativefs.ReadUpTo(s.Path(name), j.Digest.Bytes)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return Digest{Status: Absent, Reason: "target-missing"}
	case errors.Is(err, nativefs.ErrTooLarge):
		return Digest{Status: Invalid, Reason: "target-invalid"}
	case err != nil:
		return Digest{Status: Unreadable, Reason: "target-unreadable"}
	}
	document, err := digests.ReadDigest(data)
	if errors.Is(err, digests.ErrOtherSchema) {
		return Digest{Status: Stale, Reason: "target-schema-stale"}
	}
	if err != nil {
		return Digest{Status: Invalid, Reason: "target-invalid"}
	}
	return Digest{Status: Valid, Document: document}
}

// ReadBaseline reads the baseline without asking whether it belongs to a configuration.
func (s Store) ReadBaseline() Digest { return s.readDigest(baselineFile) }

// AdmitBaseline reads the baseline and admits it under a configuration. A baseline of another schema, adapter, game or save
// folder is Invalid, because no change can be told from it.
func (s Store) AdmitBaseline(config *adapter.Config) Digest {
	read := s.ReadBaseline()
	switch read.Status {
	case Valid:
		return admit(read, config)
	case Stale:
		read.Status = Invalid
	}
	return read
}

// WarnOfReset adds the warning about a baseline that is absent or invalid, so that the comparison starts from nothing.
func WarnOfReset(baseline Status, sink *warnings.Sink) {
	switch baseline {
	case Absent:
		sink.Add(warnings.BaselineAbsent, "")
	case Invalid:
		sink.Add(warnings.BaselineInvalid, "")
	}
}

// ReadCurrent reads the current digest and admits it under a configuration.
func (s Store) ReadCurrent(config *adapter.Config) Digest {
	read := s.readDigest(currentFile)
	if read.Status != Valid {
		return read
	}
	if reason := staleReason(read.Document, config); reason != "" {
		return Digest{Status: Stale, Reason: reason}
	}
	return admit(read, config)
}

// admit asks the adapter about a digest that keeps the rules of the core.
func admit(read Digest, config *adapter.Config) Digest {
	switch err := config.Admit(read.Document); {
	case errors.Is(err, adapter.ErrRejected):
		return Digest{Status: Invalid, Reason: "target-invalid"}
	case err != nil:
		return Digest{Status: ValidatorFailed, Reason: "adapter-validator-infrastructure-failed"}
	}
	return read
}

func staleReason(document *j.Value, config *adapter.Config) string {
	version, err := j.AnyInteger(document.Get("adapterVersion"))
	switch {
	case err != nil || version != config.AdapterVersion:
		return "target-adapter-stale"
	case document.Get("game").Str != config.Game:
		return "target-game-mismatch"
	case document.Get("source").Get("domainId").Str != config.SourceDomainID:
		return "target-domain-mismatch"
	}
	return ""
}

// ReadBookkeeping returns the save that was processed last. It reports false for a file that is absent or does not hold an
// identity, and an error for a file that could not be read.
func (s Store) ReadBookkeeping() (digests.Identity, bool, error) {
	data, err := nativefs.ReadUpTo(s.Path(bookkeepingFile), j.Config.Bytes)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, nativefs.ErrTooLarge) {
		return digests.Identity{}, false, nil
	}
	if err != nil {
		return digests.Identity{}, false, err
	}
	root, err := j.Parse(data, j.Config)
	if err != nil {
		return digests.Identity{}, false, nil
	}
	c := &j.Checker{}
	digests.CheckSourceIdentity(c, root)
	if c.Failed() {
		return digests.Identity{}, false, nil
	}
	return digests.IdentityOf(root), true, nil
}

const stageSerialize = "serialize"

// WriteCurrent replaces the current digest.
func (s Store) WriteCurrent(digest *j.Value) error {
	return s.WriteDocument(currentFile, j.Compact(digest), j.Digest)
}

// WriteBaseline replaces the baseline.
func (s Store) WriteBaseline(digest *j.Value) error {
	return s.WriteDocument(baselineFile, j.Compact(digest), j.Digest)
}

// RemoveBaseline deletes the baseline and reports whether there was one. It fails unless the file is gone afterwards.
func (s Store) RemoveBaseline() (existed bool, err error) {
	path := s.Path(baselineFile)
	if existed, err = exists(path); err != nil || !existed {
		return false, err
	}
	if err := nativefs.DeleteFile(path); err != nil {
		return false, err
	}
	// Windows keeps the name of a deleted file until its last reader closes it.
	remains, err := exists(path)
	if err == nil && remains {
		err = errors.New("the baseline is still present")
	}
	return true, err
}

func exists(path string) (bool, error) {
	_, err := nativefs.Lookup(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// WriteCache replaces the cached diff.
func (s Store) WriteCache(diff *j.Value) error {
	return s.WriteDocument(cacheFile, j.Compact(diff), j.Diff)
}

// WriteBookkeeping records the save that was processed last.
func (s Store) WriteBookkeeping(identity digests.Identity) error {
	return s.WriteDocument(bookkeepingFile, identity.JSON(), j.Config)
}

// WriteDocument replaces a file under state/ with a finished document.
func (s Store) WriteDocument(name string, document []byte, budget j.Budget) error {
	if len(document) > budget.Bytes {
		return &nativefs.StageError{Stage: stageSerialize, Err: nativefs.ErrTooLarge}
	}
	return nativefs.PublishReplacing(s.Path(name), document)
}

// FailureReason names the stage at which a write failed, in the words of the diagnostic protocol.
func FailureReason(prefix string, err error) string {
	stage := nativefs.StageWrite
	var failure *nativefs.StageError
	if errors.As(err, &failure) {
		stage = failure.Stage
	}
	return prefix + "-" + stage + "-failed"
}
