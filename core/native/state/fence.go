package state

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	j "companion-core/jsondoc"
	"companion-core/nativefs"
)

const (
	fenceLock        = "state-extraction-v2-entry-fence.lock"
	fenceSentinel    = "state-extraction-v2-maintenance.json"
	fenceCheckpoint  = "state-extraction-v2-cutover.json"
	fenceTokenName   = "COMPANION_STATE_EXTRACTION_MAINTENANCE_TOKEN"
	fenceTokenLength = 64
	fenceWait        = 5 * time.Second
)

// ErrMaintenance means that maintenance closes the state to every command. Its text is the line that a command prints.
var ErrMaintenance = errors.New("[maintenance] state extraction maintenance is active")

// Enter lets a command use the state unless maintenance is active, and keeps maintenance from starting until the returned
// file is closed.
func (s Store) Enter() (*os.File, error) {
	directory := s.WorkDirectory()
	if !nativefs.IsDirectory(s.root) || os.MkdirAll(directory, 0o777) != nil || !admits(directory) {
		return nil, ErrMaintenance
	}
	path := filepath.Join(directory, fenceLock)
	if file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o666); err == nil {
		_ = file.Close()
	}
	lease, err := nativefs.HoldForReading(path)
	for deadline := time.Now().Add(fenceWait); nativefs.IsSharingViolation(err) && time.Now().Before(deadline); {
		time.Sleep(lockPoll)
		lease, err = nativefs.HoldForReading(path)
	}
	if err != nil {
		return nil, ErrMaintenance
	}
	// Maintenance could have started before the lease was held, so the check runs again under the lease.
	if !admits(directory) {
		_ = lease.Close()
		return nil, ErrMaintenance
	}
	return lease, nil
}

// admits reports that no maintenance is active, or that this process carries the token of the active one. A file that
// cannot be read counts as maintenance.
func admits(directory string) bool {
	sentinel, present, err := readGate(filepath.Join(directory, fenceSentinel))
	if err != nil {
		return false
	}
	_, interrupted, err := readGate(filepath.Join(directory, fenceCheckpoint))
	if err != nil {
		return false
	}
	if !present {
		return !interrupted
	}
	result, resultErr := j.Text(sentinel.Get("result"))
	token, tokenErr := j.Hex(sentinel.Get("bypassToken"), fenceTokenLength)
	return resultErr == nil && result == "maintenance" && tokenErr == nil && os.Getenv(fenceTokenName) == token
}

func readGate(path string) (gate *j.Value, present bool, err error) {
	data, err := nativefs.ReadUpTo(path, j.Config.Bytes)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if gate, err = j.Parse(data, j.Config); err != nil {
		return nil, false, err
	}
	return gate, true, j.Require(gate.Kind == j.Object)
}
