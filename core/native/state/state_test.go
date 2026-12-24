package state

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/warnings"
)

func prepared(t *testing.T) Store {
	t.Helper()
	store := At(t.TempDir())
	if err := store.Prepare(); err != nil {
		t.Fatal(err)
	}
	return store
}

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o666); err != nil {
		t.Fatal(err)
	}
}

func TestTheFenceAdmitsOnlyTheHolderOfTheMaintenanceToken(t *testing.T) {
	token := strings.Repeat("a", fenceTokenLength)
	sentinel := func(token string) string { return `{"result":"maintenance","bypassToken":"` + token + `"}` }
	for _, test := range []struct {
		name, sentinel, checkpoint, token string
		want                              bool
	}{
		{name: "no maintenance", want: true},
		{name: "no maintenance and a token", token: token, want: true},
		{name: "no token", sentinel: sentinel(token)},
		{name: "the token", sentinel: sentinel(token), token: token, want: true},
		{name: "another token", sentinel: sentinel(token), token: strings.Repeat("b", fenceTokenLength)},
		{name: "an uppercase token", sentinel: sentinel(strings.ToUpper(token)), token: strings.ToUpper(token)},
		{name: "a short token", sentinel: sentinel("aa"), token: "aa"},
		{name: "another result", sentinel: strings.Replace(sentinel(token), "maintenance", "done", 1), token: token},
		{name: "no result", sentinel: `{"bypassToken":"` + token + `"}`, token: token},
		{name: "a damaged sentinel", sentinel: "{", token: token},
		{name: "a sentinel that is a list", sentinel: "[]", token: token},
		{name: "a checkpoint", checkpoint: "{}", token: token},
		{name: "a checkpoint and the token", sentinel: sentinel(token), checkpoint: "{}", token: token, want: true},
		{name: "a damaged checkpoint and the token", sentinel: sentinel(token), checkpoint: "{", token: token},
	} {
		t.Run(test.name, func(t *testing.T) {
			// Arrange
			store := prepared(t)
			for name, content := range map[string]string{fenceSentinel: test.sentinel, fenceCheckpoint: test.checkpoint} {
				if content != "" {
					write(t, filepath.Join(store.WorkDirectory(), name), content)
				}
			}
			t.Setenv(fenceTokenName, test.token)

			// Act
			lease, err := store.Enter()

			// Assert
			if lease != nil {
				_ = lease.Close()
			}
			if test.want != (err == nil) || (err != nil && !errors.Is(err, ErrMaintenance)) {
				t.Errorf("the entry gives %v", err)
			}
		})
	}
}

func TestAnUnreadableSentinelCountsAsMaintenance(t *testing.T) {
	store := prepared(t)
	if err := os.Mkdir(filepath.Join(store.WorkDirectory(), fenceSentinel), 0o777); err != nil {
		t.Fatal(err)
	}
	if lease, err := store.Enter(); !errors.Is(err, ErrMaintenance) {
		_ = lease.Close()
		t.Errorf("the entry gives %v", err)
	}
	if _, err := At(filepath.Join(t.TempDir(), "absent")).Enter(); !errors.Is(err, ErrMaintenance) {
		t.Errorf("an absent root gives %v", err)
	}
}

func TestAFenceLockThatIsNoFileCountsAsMaintenance(t *testing.T) {
	store := prepared(t)
	if err := os.Mkdir(filepath.Join(store.WorkDirectory(), fenceLock), 0o777); err != nil {
		t.Fatal(err)
	}
	if lease, err := store.Enter(); !errors.Is(err, ErrMaintenance) {
		_ = lease.Close()
		t.Errorf("the entry gives %v", err)
	}
}

func TestEveryOpenEntryKeepsMaintenanceOut(t *testing.T) {
	// Arrange
	store := prepared(t)
	enter := func() *os.File {
		lease, err := store.Enter()
		if err != nil {
			t.Fatal(err)
		}
		return lease
	}
	first, second := enter(), enter()
	exclusive := func() error {
		file, err := nativefs.Hold(filepath.Join(store.WorkDirectory(), fenceLock))
		if err == nil {
			_ = file.Close()
		}
		return err
	}

	// Act and assert
	if err := exclusive(); !nativefs.IsSharingViolation(err) {
		t.Errorf("two entries give %v", err)
	}
	_ = first.Close()
	if err := exclusive(); !nativefs.IsSharingViolation(err) {
		t.Errorf("one entry gives %v", err)
	}
	_ = second.Close()
	if err := exclusive(); err != nil {
		t.Errorf("no entry gives %v", err)
	}
}

func TestMaintenanceThatStartsDuringAnEntryRefusesIt(t *testing.T) {
	// Arrange
	store := prepared(t)
	lock, err := nativefs.Hold(filepath.Join(store.WorkDirectory(), fenceLock))
	if err != nil {
		t.Fatal(err)
	}
	result := make(chan error, 1)

	// Act
	go func() {
		lease, err := store.Enter()
		if lease != nil {
			_ = lease.Close()
		}
		result <- err
	}()
	select {
	case err := <-result:
		t.Fatalf("the entry did not wait for the lock: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	write(t, filepath.Join(store.WorkDirectory(), fenceSentinel), "{}")
	_ = lock.Close()

	// Assert
	if err := <-result; !errors.Is(err, ErrMaintenance) {
		t.Errorf("the entry gives %v", err)
	}
}

func TestALockIsHeldByOneAndCanBeCancelled(t *testing.T) {
	// Arrange
	store := prepared(t)
	held, err := store.LockCycle(t.Context(), 0)
	if err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(t.Context())

	// Act and assert
	if _, err := store.LockCycle(t.Context(), 0); !errors.Is(err, ErrBusy) {
		t.Errorf("a held lock gives %v", err)
	}
	time.AfterFunc(50*time.Millisecond, cancel)
	if _, err := store.LockCycle(cancelled, time.Minute); !errors.Is(err, context.Canceled) {
		t.Errorf("a cancelled wait gives %v", err)
	}
	time.AfterFunc(50*time.Millisecond, func() { _ = held.Close() })
	again, err := store.LockCycle(t.Context(), 10*time.Second)
	if err != nil {
		t.Fatalf("a released lock gives %v", err)
	}
	_ = again.Close()
	if _, err := At(filepath.Join(t.TempDir(), "absent")).LockConsume(); err == nil || errors.Is(err, ErrBusy) {
		t.Errorf("a lock in an absent folder gives %v", err)
	}
}

func TestTheReaperRemovesOnlyOldResidueOfItsOwn(t *testing.T) {
	// Arrange
	store := prepared(t)
	token := func(digit string) string { return strings.Repeat(digit, 32) }
	old := time.Now().Add(-2 * residueAge)
	stage := func(age time.Time, names ...string) {
		for _, name := range names {
			path := filepath.Join(store.Root(), name)
			write(t, path, "x")
			if err := os.Chtimes(path, age, age); err != nil {
				t.Fatal(err)
			}
		}
	}
	gone := []string{
		".tmp/work-cycle-" + token("a") + ".lease", ".tmp/work-cycle-" + token("a") + "-save.zip",
		".tmp/work-walk-12-" + token("b") + ".lease", ".tmp/work-walk-12-" + token("b") + "-dump.json",
		".tmp/work-cycle-" + token("c") + "-digest.json", ".tmp/work-anything",
		"state/current.json." + token("a") + ".tmp", "state/consumer.json." + token("b") + ".tmp",
	}
	kept := []string{
		".tmp/other", ".tmp/work-cycle-" + token("d") + ".lease", ".tmp/work-cycle-" + token("d") + "-save.zip",
		"state/current.json." + token("F") + ".tmp", "state/other.json." + token("a") + ".tmp", "state/current.json", "state/current.json." + token("a") + ".bak",
	}
	young := []string{
		".tmp/work-cycle-" + token("e") + ".lease", ".tmp/work-young", "state/current.json." + token("e") + ".tmp",
	}
	stage(old, gone...)
	stage(old, kept...)
	stage(time.Now(), young...)
	// The lease of a run is young, but one of its files can be old.
	oldMember := ".tmp/work-cycle-" + token("e") + "-save.zip"
	stage(old, oldMember)
	lease, err := nativefs.HoldExisting(filepath.Join(store.Root(), kept[1]))
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	sink := warnings.NewSink(warnings.Cycle)

	// Act
	store.Reap(sink)

	// Assert
	for _, name := range gone {
		if nativefs.IsFile(filepath.Join(store.Root(), name)) {
			t.Errorf("%s is still there", name)
		}
	}
	for _, name := range slices.Concat(kept, young, []string{oldMember}) {
		if !nativefs.IsFile(filepath.Join(store.Root(), name)) {
			t.Errorf("%s is gone", name)
		}
	}
	if list := sink.List(); len(list) != 0 {
		t.Errorf("the warnings are %v", list)
	}
}

func TestALeaseThatCannotBeOpenedGivesAWarning(t *testing.T) {
	store := prepared(t)
	held := filepath.Join(store.WorkDirectory(), "held.lease")
	write(t, held, "")
	lease, err := nativefs.HoldExisting(held)
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Close()
	for name, test := range map[string]struct {
		path  string
		warns bool
	}{
		"held": {held, false},
		"gone": {filepath.Join(store.WorkDirectory(), "gone.lease"), true},
	} {
		t.Run(name, func(t *testing.T) {
			// Arrange
			sink := warnings.NewSink(warnings.Cycle)

			// Act
			free := abandoned(test.path, sink)

			// Assert
			if list := sink.List(); free || test.warns != (len(list) == 1 && list[0].Code == warnings.CleanupDegraded) || !test.warns && len(list) != 0 {
				t.Errorf("the lease counts as abandoned: %v, and the warnings are %v", free, list)
			}
		})
	}
}

func TestTheReaperLeavesAnOvercrowdedFolderAlone(t *testing.T) {
	// Arrange
	store := prepared(t)
	old := time.Now().Add(-2 * residueAge)
	crowded := store.Path("current.json." + strings.Repeat("a", 32) + ".tmp")
	work := filepath.Join(store.WorkDirectory(), "work-old")
	for _, path := range []string{crowded, work} {
		write(t, path, "x")
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
	}
	limit := MaximumEntries
	t.Cleanup(func() { MaximumEntries = limit })
	MaximumEntries = 5
	for index := range MaximumEntries {
		write(t, store.Path(fmt.Sprintf("other-%d", index)), "")
	}
	sink := warnings.NewSink(warnings.Cycle)

	// Act
	store.Reap(sink)

	// Assert
	if !nativefs.IsFile(crowded) {
		t.Error("the reaper removed a file from the overcrowded folder")
	}
	if nativefs.IsFile(work) {
		t.Error("the reaper skipped the other folder")
	}
	if list := sink.List(); len(list) != 1 || list[0].Code != warnings.ReaperLimitExceeded || list[0].Detail != "state" {
		t.Errorf("the warnings are %v", list)
	}
}

func TestTheReaperOfTheWorkFolderLeavesTheStateAlone(t *testing.T) {
	// Arrange
	store := prepared(t)
	old := time.Now().Add(-2 * residueAge)
	residue := store.Path("current.json." + strings.Repeat("a", 32) + ".tmp")
	work := filepath.Join(store.WorkDirectory(), "work-old")
	for _, path := range []string{residue, work} {
		write(t, path, "x")
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
	}
	limit := MaximumEntries
	t.Cleanup(func() { MaximumEntries = limit })
	MaximumEntries = 5
	for index := range MaximumEntries {
		write(t, filepath.Join(store.WorkDirectory(), fmt.Sprintf("other-%d", index)), "")
	}
	crowded, relieved := warnings.NewSink(warnings.Cycle), warnings.NewSink(warnings.Cycle)

	// Act
	store.ReapWork(crowded)
	kept := nativefs.IsFile(work)
	MaximumEntries = limit
	store.ReapWork(relieved)

	// Assert
	if list := crowded.List(); !kept || len(list) != 1 || list[0].Code != warnings.ReaperLimitExceeded || list[0].Detail != "tmp" {
		t.Errorf("an overcrowded folder: kept = %v, the warnings are %v", kept, list)
	}
	if nativefs.IsFile(work) || len(relieved.List()) > 0 {
		t.Errorf("the old file is still there, or the warnings are %v", relieved.List())
	}
	if !nativefs.IsFile(residue) {
		t.Error("the reaper of the work folder removed a file of the state")
	}
}

func TestAFailedWriteNamesItsFileAndStage(t *testing.T) {
	for expected, err := range map[string]error{
		"cache-temp-write-failed":    &nativefs.StageError{Stage: nativefs.StageWrite, Err: os.ErrPermission},
		"cache-replace-failed":       &nativefs.StageError{Stage: nativefs.StageCommit, Err: os.ErrPermission},
		"baseline-temp-write-failed": os.ErrPermission,
	} {
		prefix, _, _ := strings.Cut(expected, "-")
		if reason := FailureReason(prefix, err); reason != expected {
			t.Errorf("%v gives %s", err, reason)
		}
	}
}

func TestADocumentPastItsBudgetIsNotWritten(t *testing.T) {
	store := prepared(t)
	err := store.WriteDocument(bookkeepingFile, make([]byte, j.Config.Bytes+1), j.Config)
	if reason := FailureReason("bookkeeping", err); reason != "bookkeeping-serialize-failed" {
		t.Errorf("the reason is %q", reason)
	}
	if nativefs.IsFile(store.Path(bookkeepingFile)) {
		t.Error("the document was written")
	}
}
