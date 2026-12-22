// Package pipeline turns the newest save into the current digest: it finds the save, waits until the game has finished
// writing it, runs the adapter's commands on a private copy, and publishes the result.
package pipeline

import (
	"cmp"
	"context"
	"errors"
	"io/fs"
	"path/filepath"
	"slices"
	"time"
	"unicode/utf8"

	"companion-core/adapter"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/state"
)

const (
	// StabilityAttempts is how often a save is observed before the game is taken to be still writing it.
	StabilityAttempts = 5
)

// StabilityDelay is the time between the two observations of an attempt. Only tests change it.
var StabilityDelay = 2 * time.Second

// ErrTooManyCandidates reports a save folder with more entries than the core lists.
var ErrTooManyCandidates = errors.New("the save folder holds too many entries")

var errName = errors.New("a name in the save folder is not valid Unicode")

// Save is a save file as the file system described it when the core looked.
type Save struct {
	Path     string
	Identity digests.Identity
	Size     int64
	Modified time.Time
}

// SameAs reports that nothing about the save changed between two observations.
func (s Save) SameAs(other Save) bool {
	return s.Identity == other.Identity && s.Size == other.Size
}

// Saves lists the saves of a configuration, with the newest first.
func Saves(config *adapter.Config) ([]Save, error) {
	pattern, err := parseGlob(config.SaveGlob)
	if err != nil {
		return nil, err
	}
	entries, err := nativefs.Entries(config.SaveDirectory, state.MaximumEntries, state.MaximumNameBytes)
	if errors.Is(err, nativefs.ErrTooLarge) {
		return nil, ErrTooManyCandidates
	}
	if err != nil {
		return nil, err
	}
	var saves []Save
	for _, entry := range entries {
		if !utf8.ValidString(entry.Name) {
			return nil, errName
		}
		if !entry.IsFile() || !pattern.matches(entry.Name) {
			continue
		}
		save, err := observe(filepath.Join(config.SaveDirectory, entry.Name), config.SourceDomainID)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		saves = append(saves, save)
	}
	slices.SortFunc(saves, func(left, right Save) int {
		return cmp.Or(right.Modified.Compare(left.Modified), j.CompareOrdinal(right.Identity.SaveFile, left.Identity.SaveFile))
	})
	return saves, nil
}

// observe asks the file system about a save. The listing of a folder can lag behind the file while the game writes it.
func observe(path, domainID string) (Save, error) {
	entry, err := nativefs.Lookup(path)
	if err != nil {
		return Save{}, err
	}
	return Save{
		Path:     path,
		Identity: digests.Identity{DomainID: domainID, SaveFile: entry.Name, SavedAt: digests.Timestamp(entry.Modified)},
		Size:     entry.Size,
		Modified: entry.Modified,
	}, nil
}

// IsStable waits until two observations of a save agree. It reports false when they never do. An error is a Failure, or
// the reason why the context ended.
func IsStable(ctx context.Context, save Save) (bool, error) {
	for range StabilityAttempts {
		first, err := observe(save.Path, save.Identity.DomainID)
		if err != nil {
			return false, sourceFailure(err)
		}
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-time.After(StabilityDelay):
		}
		second, err := observe(save.Path, save.Identity.DomainID)
		if err != nil {
			return false, sourceFailure(err)
		}
		if first.SameAs(second) {
			return true, nil
		}
	}
	return false, nil
}

// The phases that a Failure names.
const (
	PhaseSource      = "source"
	PhaseDump        = "dump"
	PhaseDigest      = "digest"
	PhaseCommit      = "commit"
	PhaseCache       = "cache"
	PhaseBookkeeping = "bookkeeping"
)

const (
	reasonVanished = "source-vanished"
	reasonChanged  = "source-changed"
)

// Failure is the step of the pipeline that failed, and why, in the words of the diagnostic protocol.
type Failure struct{ Phase, Reason string }

func (f *Failure) Error() string { return f.Phase + ": " + f.Reason }

// Retryable reports a failure that a newer look at the save folder can resolve.
func (f *Failure) Retryable() bool {
	return f.Phase == PhaseSource && (f.Reason == reasonVanished || f.Reason == reasonChanged)
}

func sourceFailure(err error) *Failure {
	if errors.Is(err, fs.ErrNotExist) {
		return &Failure{PhaseSource, reasonVanished}
	}
	return &Failure{PhaseSource, "source-unreadable"}
}
