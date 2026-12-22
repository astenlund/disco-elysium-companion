package containment

import (
	"crypto/rand"
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"
)

const childVariable = "COMPANION_CONTAINMENT_TEST_CHILD"

func TestMain(m *testing.M) {
	if os.Getenv(childVariable) != "" {
		// The child runs until its job ends it. The deadline ends it if the job does not.
		time.Sleep(20 * time.Second)
		os.Exit(9)
	}
	os.Exit(m.Run())
}

// startChild starts a copy of this test program and returns it with an open handle.
func startChild(t *testing.T) (*exec.Cmd, syscall.Handle) {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	child := exec.Command(executable)
	child.Env = append(os.Environ(), childVariable+"=1")
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = child.Process.Kill(); _ = child.Wait() })
	const access = 0x001F0FFF
	handle, err := syscall.OpenProcess(access, false, uint32(child.Process.Pid))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.CloseHandle(handle) })
	return child, handle
}

func endsSoon(t *testing.T, handle syscall.Handle) {
	t.Helper()
	if state, err := syscall.WaitForSingleObject(handle, 10_000); err != nil || state != syscall.WAIT_OBJECT_0 {
		t.Fatalf("the process still runs: state = %d, err = %v", state, err)
	}
}

func TestClosingAJobEndsItsProcesses(t *testing.T) {
	job, err := NewJob("")
	if err != nil {
		t.Fatal(err)
	}
	_, handle := startChild(t)
	if member, err := job.Contains(handle); err != nil || member {
		t.Errorf("member = %v, err = %v before the assignment", member, err)
	}
	if err := job.Assign(handle); err != nil {
		t.Fatal(err)
	}
	if member, err := job.Contains(handle); err != nil || !member {
		t.Errorf("member = %v, err = %v after the assignment", member, err)
	}
	if err := job.Close(); err != nil {
		t.Fatal(err)
	}
	endsSoon(t, handle)
}

func TestTerminateEndsAJobsProcessesWithItsCode(t *testing.T) {
	job, err := NewJob("")
	if err != nil {
		t.Fatal(err)
	}
	defer job.Close()
	child, handle := startChild(t)
	if err := job.Assign(handle); err != nil {
		t.Fatal(err)
	}
	if err := job.Terminate(7); err != nil {
		t.Fatal(err)
	}
	endsSoon(t, handle)
	if _ = child.Wait(); child.ProcessState.ExitCode() != 7 {
		t.Errorf("exit code = %d", child.ProcessState.ExitCode())
	}
}

func TestANamedJobIsCreatedOnce(t *testing.T) {
	name := "Local" + string(rune(92)) + "companion-containment-test-" + rand.Text()
	job, err := NewJob(name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := NewJob(name); err != ErrUnavailable {
		t.Errorf("err = %v, expected %v", err, ErrUnavailable)
	}
	if err := job.Close(); err != nil {
		t.Fatal(err)
	}
	again, err := NewJob(name)
	if err != nil {
		t.Fatalf("the refused creation kept the job: %v", err)
	}
	_ = again.Close()
}

func TestCreationTimeIdentifiesARunningProcess(t *testing.T) {
	_, handle := startChild(t)
	first, err := CreationTime(handle)
	if err != nil {
		t.Fatal(err)
	}
	if second, err := CreationTime(handle); err != nil || first != second || len(first) != 18 {
		t.Errorf("first = %s, second = %s, err = %v", first, second, err)
	}
	if _, err := CreationTime(0); err != ErrUnavailable {
		t.Errorf("err = %v, expected %v", err, ErrUnavailable)
	}
}
