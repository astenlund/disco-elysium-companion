// Package outbox owns the hand-over of state changes to the runtime: the record files under state/outbox, the ledger that
// proves which of them are settled, and the marker that names the consumer. Every caller holds the consume lock.
package outbox

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"

	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/state"
	"companion-core/warnings"
)

const (
	directoryName  = "outbox"
	ledgerName     = "ledger.json"
	quarantineName = "quarantine"

	// PendingLimit is how many records may wait for the runtime.
	PendingLimit = 16
	// childLimit bounds the entries of the outbox folder for new records. The entries between it and discoveryLimit
	// stay free for the files of a repair.
	childLimit        = 1024
	discoveryLimit    = 1032
	quarantineEntries = 64
)

var (
	recordName     = regexp.MustCompile(`^event-([0-9]{16})[.]json$`)
	siblingName    = regexp.MustCompile(`^(ledger[.]json|event-[0-9]{16}[.]json)[.][0-9a-f]{32}[.](?:tmp|bak)$`)
	quarantineFile = regexp.MustCompile(`^(event-[0-9]{16}[.]json)[.][0-9a-f]{32}[.]invalid$`)
)

var errNoRoom = errors.New("the outbox has no room for the files of this step")

func nameOf(sequence int64) string { return fmt.Sprintf("event-%016d.json", sequence) }

// sequenceOf returns the sequence that a record's file name holds.
func sequenceOf(name string) (int64, bool) {
	match := recordName.FindStringSubmatch(name)
	if match == nil {
		return 0, false
	}
	sequence, err := strconv.ParseInt(match[1], 10, 64)
	return sequence, err == nil && sequence >= 1 && sequence <= j.MaximumSequence
}

func isRecordName(name string) bool {
	_, ok := sequenceOf(name)
	return ok
}

func isSibling(name string) bool {
	match := siblingName.FindStringSubmatch(name)
	return match != nil && (match[1] == ledgerName || isRecordName(match[1]))
}

func isQuarantined(name string) bool {
	match := quarantineFile.FindStringSubmatch(name)
	return match != nil && isRecordName(match[1])
}

func newToken() string {
	token := make([]byte, 16)
	// Read never fails: it ends the program if the system has no random numbers.
	_, _ = rand.Read(token)
	return hex.EncodeToString(token)
}

// folder is the outbox folder of a store.
type folder struct {
	store       state.Store
	operational *warnings.Sink
}

func (f folder) path(name string) string { return filepath.Join(f.store.Path(directoryName), name) }

func (f folder) entries() ([]nativefs.Entry, error) { return list(f.store.Path(directoryName)) }

func list(path string) ([]nativefs.Entry, error) {
	return nativefs.Entries(path, discoveryLimit, state.MaximumNameBytes)
}

// requireRoom fails unless the folder can take more entries. The count is always a fresh one, so what an earlier step
// could not remove still takes its place.
func (f folder) requireRoom(entries, limit int) error {
	present, err := f.entries()
	if err == nil && len(present)+entries > limit {
		err = errNoRoom
	}
	return err
}

// ledgerEntries is how many entries a write of the ledger adds for a moment: its new bytes, and a backup of the old ones.
func (f folder) ledgerEntries() (int, error) {
	entry, err := nativefs.Lookup(f.path(ledgerName))
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return 1, nil
	case err == nil && !entry.IsOrdinaryFile():
		return 0, errors.New("the ledger is not an ordinary file")
	}
	return 2, err
}

// quarantineEntry is one until the folder for refused records exists.
func (f folder) quarantineEntry() (int, error) {
	entry, err := nativefs.Lookup(f.path(quarantineName))
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return 1, nil
	case err == nil && !entry.IsOrdinaryDirectory():
		return 0, errors.New("the quarantine is not an ordinary directory")
	}
	return 0, err
}

func (f folder) removeSiblings() error {
	entries, err := f.entries()
	for _, entry := range entries {
		if isSibling(entry.Name) && entry.IsOrdinaryFile() {
			f.remove(entry.Name)
		}
	}
	return err
}

// remove deletes a file. One that stays behind only gives a warning, because the next command tries again.
func (f folder) remove(name string) {
	if err := nativefs.DeleteFile(f.path(name)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		f.operational.Add(warnings.CleanupDegraded, "")
	}
}

// records returns the names of the record files in the order of their sequences.
func (f folder) records() ([]string, error) {
	entries, err := f.entries()
	var names []string
	for _, entry := range entries {
		if isRecordName(entry.Name) && entry.IsOrdinaryFile() {
			names = append(names, entry.Name)
		}
	}
	slices.Sort(names)
	return names, err
}

// content is what a record file holds. Data ends one byte after the size limit, but SHA256 covers the whole file.
type content struct {
	data   []byte
	sha256 string
}

func (f folder) read(name string) (content, error) {
	file, err := nativefs.OpenShared(f.path(name))
	if err != nil {
		return content{}, err
	}
	defer file.Close()
	hash := sha256.New()
	data, err := io.ReadAll(io.LimitReader(io.TeeReader(file, hash), int64(j.StateEvent.Bytes)+1))
	if err == nil {
		_, err = io.Copy(hash, file)
	}
	return content{data: data, sha256: hex.EncodeToString(hash.Sum(nil))}, err
}

// requireContent fails unless a record still holds the bytes on which a decision about it was based.
func (f folder) requireContent(name, sha256 string) error {
	found, err := f.read(name)
	if err == nil && found.sha256 != sha256 {
		err = errors.New("the record changed")
	}
	return err
}

// quarantine moves a refused record out of the outbox. The ledger already settles it, so a failure only gives a warning.
func (f folder) quarantine(name, sha256 string) {
	move := func() error {
		if err := f.requireContent(name, sha256); err != nil {
			return err
		}
		if err := f.prepareQuarantine(); err != nil {
			return err
		}
		if err := f.requireContent(name, sha256); err != nil {
			return err
		}
		return nativefs.MoveNoReplace(f.path(name), filepath.Join(f.path(quarantineName), name+"."+newToken()+".invalid"))
	}
	if move() != nil {
		f.operational.Add(warnings.CleanupDegraded, "")
	}
}

// prepareQuarantine creates the folder for refused records and removes the oldest ones until another fits.
func (f folder) prepareQuarantine() error {
	missing, err := f.quarantineEntry()
	if err != nil {
		return err
	}
	directory := f.path(quarantineName)
	if missing > 0 {
		if err := f.requireRoom(missing, discoveryLimit); err != nil {
			return err
		}
		if err := makeDirectory(directory); err != nil {
			return err
		}
	}
	entries, err := list(directory)
	if err != nil {
		return err
	}
	excess := len(entries) - quarantineEntries + 1
	removable := slices.DeleteFunc(entries, func(entry nativefs.Entry) bool {
		return !isQuarantined(entry.Name) || !entry.IsOrdinaryFile()
	})
	if excess > len(removable) {
		return errNoRoom
	}
	slices.SortFunc(removable, func(left, right nativefs.Entry) int {
		if order := left.Modified.Compare(right.Modified); order != 0 {
			return order
		}
		return j.CompareOrdinal(left.Name, right.Name)
	})
	for _, entry := range removable[:max(excess, 0)] {
		if err := nativefs.DeleteFile(filepath.Join(directory, entry.Name)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	return nil
}
