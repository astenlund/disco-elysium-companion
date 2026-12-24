package state

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"companion-core/nativefs"
	"companion-core/warnings"
)

const (
	// residueAge is how old a file must be before the reaper takes it for the residue of a run that ended early.
	residueAge = time.Hour
	// MaximumNameBytes bounds the names in every folder that the core lists.
	MaximumNameBytes = 16777216

	workPrefix  = "work-"
	leaseSuffix = ".lease"
)

// MaximumEntries bounds every folder that the core lists. Only tests change it.
var MaximumEntries = 65536

var (
	leaseName     = regexp.MustCompile("^work-(?:cycle|walk-(?:0|[1-9][0-9]*))-[0-9a-f]{32}[.]lease$")
	stateTempName = regexp.MustCompile("^(?:current|baseline|diff-since-last-read|last-processed|consumer)[.]json[.][0-9a-f]{32}[.]tmp$")
)

// Reap removes what earlier runs left behind in the work folder and under state/. A failure only gives a warning.
func (s Store) Reap(sink *warnings.Sink) {
	s.ReapWork(sink)
	entries, ok := list(filepath.Join(s.root, "state"), "state", sink)
	if !ok {
		return
	}
	for _, entry := range entries {
		if entry.IsFile() && stateTempName.MatchString(entry.Name) && isResidue(entry) {
			remove(s.Path(entry.Name), sink)
		}
	}
}

// ReapWork removes what earlier runs left behind in the work folder. The files of a run belong to a lease file, which the
// run holds open while it lives, so a lease that another process holds protects its whole group.
func (s Store) ReapWork(sink *warnings.Sink) {
	directory := s.WorkDirectory()
	entries, ok := list(directory, "tmp", sink)
	if !ok {
		return
	}
	leased := map[string]bool{}
	for _, lease := range entries {
		if !lease.IsFile() || !leaseName.MatchString(lease.Name) {
			continue
		}
		members := groupMembers(entries, lease.Name)
		for _, member := range members {
			leased[member] = true
		}
		if !isResidue(lease) || !abandoned(filepath.Join(directory, lease.Name), sink) {
			continue
		}
		// The lease goes last, so an interrupted removal leaves a group that the next run still recognizes.
		for _, member := range append(members, lease.Name) {
			remove(filepath.Join(directory, member), sink)
		}
	}
	for _, entry := range entries {
		if entry.IsFile() && strings.HasPrefix(entry.Name, workPrefix) && !leaseName.MatchString(entry.Name) && !leased[entry.Name] && isResidue(entry) {
			remove(filepath.Join(directory, entry.Name), sink)
		}
	}
}

func groupMembers(entries []nativefs.Entry, lease string) []string {
	prefix := strings.TrimSuffix(lease, leaseSuffix) + "-"
	var members []string
	for _, entry := range entries {
		if entry.IsFile() && strings.HasPrefix(entry.Name, prefix) {
			members = append(members, entry.Name)
		}
	}
	return members
}

func isResidue(entry nativefs.Entry) bool { return time.Since(entry.Modified) > residueAge }

// abandoned reports that no process holds a lease. Only a sharing violation shows that a process holds it, so every other
// failure gives a warning.
func abandoned(lease string, sink *warnings.Sink) bool {
	file, err := nativefs.HoldExisting(lease)
	if err == nil {
		return file.Close() == nil
	}
	if !nativefs.IsSharingViolation(err) {
		sink.Add(warnings.CleanupDegraded, "")
	}
	return false
}

func list(directory, name string, sink *warnings.Sink) ([]nativefs.Entry, bool) {
	entries, err := nativefs.Entries(directory, MaximumEntries, MaximumNameBytes)
	switch {
	case err == nil:
		return entries, true
	case errors.Is(err, nativefs.ErrTooLarge):
		sink.Add(warnings.ReaperLimitExceeded, name)
	case !errors.Is(err, fs.ErrNotExist):
		sink.Add(warnings.CleanupDegraded, "")
	}
	return nil, false
}

func remove(path string, sink *warnings.Sink) {
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		sink.Add(warnings.CleanupDegraded, "")
	}
}
