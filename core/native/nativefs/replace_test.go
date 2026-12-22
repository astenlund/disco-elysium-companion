package nativefs

import (
	"bytes"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// replacements is how often the probe replaces a file while others read it.
const replacements = 1200

func TestReplacementsUnderOpenReadersShowOnlyWholeVersions(t *testing.T) {
	// Arrange
	target := filepath.Join(t.TempDir(), "current.json")
	version := func(index int) []byte { return bytes.Repeat([]byte{byte('a' + index%26)}, 64*1024) }
	if err := PublishReplacing(target, version(0)); err != nil {
		t.Fatal(err)
	}
	whole := func(data []byte) bool {
		return len(data) == 64*1024 && bytes.Count(data, data[:1]) == len(data)
	}
	var reads, misses atomic.Int64
	done := make(chan struct{})
	var readers sync.WaitGroup
	for range 3 {
		readers.Go(func() {
			for {
				select {
				case <-done:
					return
				default:
				}
				data, err := ReadUpTo(target, 1<<20)
				// ReplaceFileW moves the old file away before it moves the new one in, so an open in between fails.
				if errors.Is(err, fs.ErrNotExist) || IsSharingViolation(err) {
					misses.Add(1)
					continue
				}
				if err != nil {
					t.Errorf("a reader failed: %v", err)
					return
				}
				if !whole(data) {
					t.Errorf("a reader saw %d mixed bytes", len(data))
					return
				}
				reads.Add(1)
			}
		})
	}

	// Act
	for index := 1; index <= replacements; index++ {
		held, err := OpenShared(target)
		if err != nil {
			t.Errorf("replacement %d: the target cannot be opened: %v", index, err)
			break
		}
		err = PublishReplacing(target, version(index))
		old, readErr := io.ReadAll(held)
		_ = held.Close()
		if err != nil || readErr != nil || !bytes.Equal(old, version(index-1)) {
			t.Errorf("replacement %d: %v, and the open reader got %d bytes and %v", index, err, len(old), readErr)
			break
		}
	}
	close(done)
	readers.Wait()

	// Assert
	t.Logf("%d replacements, %d complete reads, %d reads that found no readable file", replacements, reads.Load(), misses.Load())
	if reads.Load() == 0 {
		t.Error("no reader read the file")
	}
	if data, err := os.ReadFile(target); err != nil || !bytes.Equal(data, version(replacements)) {
		t.Errorf("the last version is not in place: %v", err)
	}
	expectNames(t, filepath.Dir(target), "current.json")
}

func TestAReplacementWaitsForAReaderThatForbidsIt(t *testing.T) {
	for _, test := range []struct {
		name string
		held time.Duration
		want error
	}{
		{"a short read", 100 * time.Millisecond, nil},
		{"a long read", 0, errorSharingViolation},
	} {
		t.Run(test.name, func(t *testing.T) {
			// Arrange
			target := filepath.Join(t.TempDir(), "current.json")
			if err := os.WriteFile(target, []byte("old"), 0o666); err != nil {
				t.Fatal(err)
			}
			reader, err := HoldForReading(target)
			if err != nil {
				t.Fatal(err)
			}
			defer reader.Close()
			if test.held > 0 {
				time.AfterFunc(test.held, func() { _ = reader.Close() })
			}

			// Act
			began := time.Now()
			err = PublishReplacing(target, []byte("new"))
			took := time.Since(began)
			_ = reader.Close()

			// Assert
			want := "new"
			if test.want != nil {
				want = "old"
				var stage *StageError
				if !errors.As(err, &stage) || stage.Stage != StageCommit || !IsSharingViolation(err) {
					t.Errorf("the failure is %v", err)
				}
				// Four waits of 40, 80, 120 and 160 milliseconds lie between the five attempts.
				if took < 400*time.Millisecond {
					t.Errorf("the publication gave up after %v", took)
				}
			} else if err != nil {
				t.Error(err)
			}
			if data, err := os.ReadFile(target); err != nil || string(data) != want {
				t.Errorf("the target holds %q, %v", data, err)
			}
			expectNames(t, filepath.Dir(target), "current.json")
		})
	}
}

func TestOnlyASharingViolationIsTriedAgain(t *testing.T) {
	for failure, expected := range map[error]int{errorSharingViolation: 5, fs.ErrPermission: 1, nil: 1} {
		calls := 0
		err := retrySharing(func() error { calls++; return failure })
		if calls != expected || err != failure {
			t.Errorf("%v: %d calls give %v", failure, calls, err)
		}
	}
}

// The check for an old file can miss one that another process creates a moment later.
func TestTheMoveForANewFileReplacesOneThatAppearedMeanwhile(t *testing.T) {
	directory := t.TempDir()
	staged, target := filepath.Join(directory, "staged"), filepath.Join(directory, "target")
	if err := errors.Join(os.WriteFile(staged, []byte("new"), 0o666), os.WriteFile(target, []byte("old"), 0o666)); err != nil {
		t.Fatal(err)
	}
	if err := moveReplacing(staged, target); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "new" {
		t.Errorf("the target holds %q, %v", data, err)
	}
	expectNames(t, directory, "target")
}

func TestAnIncompleteWriteLeavesOnlyTheOldFile(t *testing.T) {
	directory := t.TempDir()
	target := filepath.Join(directory, "current.json")
	if err := os.WriteFile(target, []byte("old"), 0o666); err != nil {
		t.Fatal(err)
	}
	interrupted := func(path string, data []byte) error {
		if err := os.WriteFile(path, data[:1], 0o666); err != nil {
			t.Error(err)
		}
		return errCreated
	}
	err := publishStaged(target, []byte("new"), interrupted, func(string, string) error {
		t.Error("the incomplete file was moved into place")
		return nil
	})
	var stage *StageError
	if !errors.As(err, &stage) || stage.Stage != StageWrite {
		t.Errorf("the failure is %v", err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "old" {
		t.Errorf("the target holds %q, %v", data, err)
	}
	expectNames(t, directory, "current.json")
}

func TestAPublicationNamesTheStageThatFailed(t *testing.T) {
	directory := t.TempDir()
	squatted := filepath.Join(directory, "squatted.json")
	if err := os.Mkdir(squatted, 0o777); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ target, stage string }{
		{filepath.Join(directory, "absent", "current.json"), StageWrite},
		{squatted, StageCommit},
	} {
		err := PublishReplacing(test.target, []byte("new"))
		var stage *StageError
		if !errors.As(err, &stage) || stage.Stage != test.stage {
			t.Errorf("%s: the failure is %v", test.target, err)
		}
		if IsSharingViolation(err) {
			t.Errorf("%s: the failure asks for a repeat that cannot cure it: %v", test.target, err)
		}
	}
	expectNames(t, directory, "squatted.json")
}

func TestEntriesRefusesAFolderPastItsLimits(t *testing.T) {
	directory := t.TempDir()
	for _, name := range []string{"one", "two", "three"} {
		if err := os.WriteFile(filepath.Join(directory, name), []byte(name), 0o666); err != nil {
			t.Fatal(err)
		}
	}
	for _, test := range []struct {
		count, bytes int
		want         error
	}{{3, 11, nil}, {2, 11, ErrTooLarge}, {3, 10, ErrTooLarge}} {
		entries, err := Entries(directory, test.count, test.bytes)
		if !errors.Is(err, test.want) || (err == nil && len(entries) != 3) {
			t.Errorf("limits %d and %d give %d entries and %v", test.count, test.bytes, len(entries), err)
		}
	}
	if _, err := Entries(filepath.Join(directory, "absent"), 1, 1); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("an absent folder gives %v", err)
	}
}

func TestReadUpToTellsAbsentLongAndExactFilesApart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "file")
	if _, err := ReadUpTo(path, 4); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("an absent file gives %v", err)
	}
	if err := os.WriteFile(path, []byte("four"), 0o666); err != nil {
		t.Fatal(err)
	}
	if data, err := ReadUpTo(path, 4); err != nil || string(data) != "four" {
		t.Errorf("a file at the limit gives %q, %v", data, err)
	}
	if _, err := ReadUpTo(path, 3); !errors.Is(err, ErrTooLarge) {
		t.Errorf("a file past the limit gives %v", err)
	}
}

func TestIsFullyQualified(t *testing.T) {
	for path, want := range map[string]bool{
		`C:\a`: true, `c:/a`: true, `\\server\share`: true, `//server/share`: true, `\\?\C:\a`: true,
		"": false, "a": false, `a\b`: false, `\a`: false, "C:": false, "C:a": false, `1:\a`: false, `.\a`: false,
	} {
		if IsFullyQualified(path) != want {
			t.Errorf("IsFullyQualified(%q) is %v", path, !want)
		}
	}
}

func expectNames(t *testing.T, directory string, want ...string) {
	t.Helper()
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	if len(names) != len(want) {
		t.Errorf("the folder holds %q instead of %q", names, want)
		return
	}
	for index := range want {
		if names[index] != want[index] {
			t.Errorf("the folder holds %q instead of %q", names, want)
		}
	}
}
