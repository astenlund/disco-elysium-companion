package winproc

import (
	"crypto/rand"
	"encoding/hex"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"unsafe"
)

const standInVariable = "COMPANION_WINPROC_TEST_STANDIN"

// TestMain lets a copy of the test binary stand in for a game: it runs until its input closes.
func TestMain(m *testing.M) {
	if os.Getenv(standInVariable) != "" {
		_, _ = os.Stdout.Write([]byte("ready"))
		_, _ = io.Copy(io.Discard, os.Stdin)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type standIn struct {
	pid  int
	stop func()
}

// program copies the test binary under a unique name, so that no other process on the computer matches it.
func program(t *testing.T) (string, string) {
	t.Helper()
	token := make([]byte, 8)
	if _, err := rand.Read(token); err != nil {
		t.Fatal(err)
	}
	source, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	name := "Standin-" + hex.EncodeToString(token) + ".exe"
	file := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(file, source, 0o755); err != nil {
		t.Fatal(err)
	}
	return name, file
}

func start(t *testing.T, file string) standIn {
	t.Helper()
	return startWith(t, file, nil)
}

func startWith(t *testing.T, file string, attributes *syscall.SysProcAttr) standIn {
	t.Helper()
	command := exec.Command(file)
	command.SysProcAttr = attributes
	command.Env = append(os.Environ(), standInVariable+"=1")
	input, err := command.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	output, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	stopped := false
	stop := func() {
		if !stopped {
			stopped = true
			_ = input.Close()
			_ = command.Wait()
		}
	}
	t.Cleanup(stop)
	if _, err := io.ReadFull(output, make([]byte, 5)); err != nil {
		t.Fatal(err)
	}
	return standIn{command.Process.Pid, stop}
}

func TestNamedFollowsAProgramThroughStartAndExit(t *testing.T) {
	// Arrange
	name, file := program(t)

	// Act
	before, beforeErr := Named(name)
	game := start(t, file)
	during, duringErr := Named(strings.ToUpper(name))
	game.stop()
	after, afterErr := Named(name)

	// Assert
	if beforeErr != nil || duringErr != nil || afterErr != nil {
		t.Fatal(beforeErr, duringErr, afterErr)
	}
	if len(before) != 0 || len(after) != 0 {
		t.Fatalf("a program that does not run was listed: %v %v", before, after)
	}
	if len(during) != 1 || during[0].PID != game.pid || !ValidCreationToken(during[0].Created) {
		t.Fatalf("the running program was not identified: %v", during)
	}
}

func TestNamedListsEveryProcessOfTheProgram(t *testing.T) {
	// Arrange
	name, file := program(t)
	first, second := start(t, file), start(t, file)

	// Act
	listed, err := Named(name)

	// Assert
	if err != nil || len(listed) != 2 {
		t.Fatalf("expected two processes, got %v %v", listed, err)
	}
	found := map[int]string{listed[0].PID: listed[0].Created, listed[1].PID: listed[1].Created}
	if found[first.pid] == "" || found[second.pid] == "" {
		t.Fatalf("the listed processes are not the started ones: %v", listed)
	}
}

func TestAProcessThatEndedOrLostItsNumberIsLeftOut(t *testing.T) {
	// Arrange: the listing still names a process that has ended, and a number that a process of another program holds.
	name, file := program(t)
	ended, running := start(t, file), start(t, file)
	ended.stop()

	// Act
	identities, err := identify(name, map[int]bool{ended.pid: true, os.Getpid(): true, running.pid: true})

	// Assert
	if err != nil || len(identities) != 1 || identities[0].PID != running.pid {
		t.Fatalf("expected only the running process, got %v %v", identities, err)
	}
}

func TestTooManyProcessesAreNotReported(t *testing.T) {
	// Arrange
	listed := map[int]bool{}
	for pid := 1; pid <= maximumNamed+1; pid++ {
		listed[pid] = true
	}

	// Act
	identities, err := identify("any.exe", listed)

	// Assert
	if err != ErrUnavailable || identities != nil {
		t.Fatalf("expected an unavailable observation, got %v %v", identities, err)
	}
}

// closedToEveryone returns process attributes with an empty access list, which lets nobody open the process.
func closedToEveryone(t *testing.T) *syscall.SysProcAttr {
	t.Helper()
	text, err := syscall.UTF16PtrFromString("D:P")
	if err != nil {
		t.Fatal(err)
	}
	security := &syscall.SecurityAttributes{}
	security.Length = uint32(unsafe.Sizeof(*security))
	convert := syscall.NewLazyDLL("advapi32.dll").NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
	const revision = 1
	if converted, _, callError := convert.Call(uintptr(unsafe.Pointer(text)), revision, uintptr(unsafe.Pointer(&security.SecurityDescriptor)), 0); converted == 0 {
		t.Fatal(callError)
	}
	t.Cleanup(func() { _, _ = syscall.LocalFree(syscall.Handle(security.SecurityDescriptor)) })
	return &syscall.SysProcAttr{ProcessAttributes: security}
}

func TestNamedReportsARunningProcessWhoseCreationTimeCannotBeRead(t *testing.T) {
	// Arrange
	name, file := program(t)
	closed := startWith(t, file, closedToEveryone(t))
	found, err := programs(name)
	if err != nil || len(found) != 1 || !found[closed.pid] {
		t.Fatalf("the stand-in is not listed: %v %v", found, err)
	}

	// Act
	listed, err := Named(name)

	// Assert
	if err != ErrUnavailable || listed != nil {
		t.Fatalf("expected an unavailable observation, got %v %v", listed, err)
	}
}
