package nativefs

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"syscall"
	"time"
	"unsafe"
)

const (
	moveReplaceExisting   = 0x1
	errorSharingViolation = syscall.Errno(32)
	// commitAttempts is how often a publication tries to move its bytes into place while another process holds the target.
	commitAttempts = 5
	commitDelay    = 40 * time.Millisecond
)

// Stages of a publication that a StageError names.
const (
	StageWrite  = "temp-write"
	StageCommit = "replace"
)

// StageError tells which stage of a publication failed. After a failed stage the target holds what it held before.
type StageError struct {
	Stage string
	Err   error
}

func (e *StageError) Error() string { return e.Stage + " failed: " + e.Err.Error() }
func (e *StageError) Unwrap() error { return e.Err }

// PublishNew writes a complete new file at target, which must not exist: it stages the bytes in a sibling with a
// unique name, flushes them and moves the sibling into place without replacement. A failure is a StageError and leaves
// no sibling behind unless the sibling cannot be deleted. Unlike PublishValidated it does not admit the folders on the
// way, so the caller answers for the path.
func PublishNew(target string, data []byte) error {
	return publishStaged(target, data, writeNew, func(staged, target string) error {
		return retrySharing(func() error { return moveNoReplace(staged, target) })
	})
}

// PublishReplacing is PublishNew for a target that may exist. An existing file is replaced in one step, so a reader
// sees either the old bytes or the new ones.
func PublishReplacing(target string, data []byte) error {
	return publishStaged(target, data, writeNew, func(staged, target string) error {
		if !IsFile(target) {
			return retrySharing(func() error { return moveReplacing(staged, target) })
		}
		backup, err := uniqueSibling(target, ".bak")
		if err != nil {
			return err
		}
		if err := retrySharing(func() error { return replaceFile(target, staged, backup) }); err != nil {
			return err
		}
		// The new bytes are in place, so a backup that stays behind is only residue.
		_ = DeleteFile(backup)
		return nil
	})
}

func publishStaged(target string, data []byte, write func(string, []byte) error, commit func(staged, target string) error) error {
	target, err := FullPath(target)
	if err != nil {
		return &StageError{StageWrite, err}
	}
	staged, err := uniqueSibling(target, ".tmp")
	if err != nil {
		return &StageError{StageWrite, err}
	}
	if err := write(staged, data); err != nil {
		if err == errCreated {
			_ = DeleteFile(staged)
		}
		return &StageError{StageWrite, err}
	}
	if err := commit(staged, target); err != nil {
		_ = DeleteFile(staged)
		return &StageError{StageCommit, err}
	}
	return nil
}

// retrySharing repeats a commit that fails because another process holds the file open.
func retrySharing(commit func() error) error {
	for attempt := 1; ; attempt++ {
		err := commit()
		if err == nil || attempt == commitAttempts || !IsSharingViolation(err) {
			return err
		}
		time.Sleep(time.Duration(attempt) * commitDelay)
	}
}

// IsSharingViolation reports a failure that another process causes by holding the file open.
func IsSharingViolation(err error) bool { return errors.Is(err, errorSharingViolation) }

func uniqueSibling(target, suffix string) (string, error) {
	token := make([]byte, 16)
	if _, err := rand.Read(token); err != nil {
		return "", err
	}
	return target + "." + hex.EncodeToString(token) + suffix, nil
}

func moveReplacing(source, destination string) error {
	from, err := extended(source)
	if err != nil {
		return err
	}
	to, err := extended(destination)
	if err != nil {
		return err
	}
	if ok, _, callError := procMoveFileExW.Call(uintptr(unsafe.Pointer(from)), uintptr(unsafe.Pointer(to)), moveReplaceExisting); ok == 0 {
		return callError
	}
	return nil
}
