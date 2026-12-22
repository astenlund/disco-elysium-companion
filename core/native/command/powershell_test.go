package command

import (
	"bytes"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"sync"
	"testing"

	"companion-core/paritytest"
	"companion-core/stubadapter"
)

// comparePowerShell names the environment variable that runs the PowerShell core. The value "write" replaces the
// reference vectors, and any other value compares a mix of both cores with them.
const comparePowerShell = "COMPANION_COMPARE_POWERSHELL"

// powershellCore runs the scripts of the PowerShell core.
type powershellCore struct{ folder string }

var scripts = map[string]string{
	"turn-context":       "Get-ValidatedTurnContext.ps1",
	"update":             "Update-CompanionState.ps1",
	"diff":               "Get-Diff.ps1",
	"last-eventful-span": "Find-LastEventfulSpan.ps1",
	"publish":            "Publish-StateEvent.ps1",
	"settle":             "Set-StateEventSettlement.ps1",
	"consumer":           "Set-CompanionConsumer.ps1",
}

const powershellPackage = "adapters/" + adapterName + "/releases/2/schema-2/adapters/" + adapterName

func (powershellCore) install(f *fixture) {
	stubadapter.Install(f.t, f.path(powershellPackage+"/fake.exe"))
	f.write(powershellPackage+"/Validate-Digest.psm1", fakeValidatorModule)
}

func (powershellCore) configure() map[string]any {
	return stubadapter.Commands("{artifactRoot}/adapters/" + adapterName + "/fake.exe")
}

func (p powershellCore) run(f *fixture, arguments []string) (int, []byte, []byte) {
	f.t.Helper()
	command := exec.Command("pwsh", append([]string{"-NoProfile", "-File", filepath.Join(p.folder, scripts[arguments[0]])}, arguments[1:]...)...)
	command.Dir = f.root
	var stdout, stderr bytes.Buffer
	command.Stdout, command.Stderr = &stdout, &stderr
	err := command.Run()
	var exit *exec.ExitError
	if err != nil && !errors.As(err, &exit) {
		f.t.Fatal(err)
	}
	return command.ProcessState.ExitCode(), stdout.Bytes(), stderr.Bytes()
}

func powershellOrSkip(t *testing.T) (core powershellCore, mode string) {
	t.Helper()
	mode = os.Getenv(comparePowerShell)
	if mode == "" {
		t.Skip("set " + comparePowerShell + " to run the PowerShell core")
	}
	folder, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	return powershellCore{folder: folder}, mode
}

// TestBothCoresAgree runs every scenario with the two cores in turn, so that each one continues from what the other one
// wrote.
func TestBothCoresAgree(t *testing.T) {
	powershell, mode := powershellOrSkip(t)
	var mutex sync.Mutex
	vectors := map[string][]step{}
	if mode != "write" {
		paritytest.Read(t, vectorFile, &vectors)
	}
	t.Cleanup(func() {
		if mode == "write" && !t.Failed() {
			writeVectors(t, vectors)
		}
	})
	for _, name := range slices.Sorted(maps.Keys(scenarios)) {
		run := func(t *testing.T, engines ...engine) []step {
			f := newFixture(t, engines...)
			scenarios[name](f)
			return f.steps
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if mode == "write" {
				reference := run(t, powershell)
				mutex.Lock()
				defer mutex.Unlock()
				vectors[name] = reference
				return
			}
			for title, engines := range map[string][]engine{"go first": {goCore{}, powershell}, "powershell first": {powershell, goCore{}}} {
				t.Run(title, func(t *testing.T) {
					t.Parallel()
					compareMixed(t, vectors[name], run(t, engines...), deliberate[name], engines)
				})
			}
		})
	}
}

// compareMixed applies the deliberate differences only to the steps of the Go core.
func compareMixed(t *testing.T, reference, actual []step, differences []difference, engines []engine) {
	t.Helper()
	if len(reference) != len(actual) {
		t.Fatalf("%d steps ran, but %d were expected", len(actual), len(reference))
	}
	for index := range reference {
		var applied []difference
		if _, ok := engines[index%len(engines)].(goCore); ok {
			applied = differences
		}
		compareStep(t, index, reference[index], actual[index], applied)
	}
}

func TestBothWatchersLeaveTheSameState(t *testing.T) {
	powershell, mode := powershellOrSkip(t)
	if mode == "write" {
		t.Skip("the watcher has no vectors")
	}
	t.Parallel()
	f := newFixture(t, powershell)
	f.save("s-a.zip", 0, clues(7))

	files := watchUntilDone(f, func() func() {
		command := exec.Command("pwsh", "-NoProfile", "-File", filepath.Join(powershell.folder, "Watch-Saves.ps1"), "-Adapter", adapterName, "-CompanionRoot", f.root, "-IntervalSeconds", "2")
		f.must(command.Start())
		return sync.OnceFunc(func() {
			_ = command.Process.Kill()
			_ = command.Wait()
		})
	})

	if expected := updated(t, goCore{}); !reflect.DeepEqual(files, expected) {
		t.Errorf("files = %v, expected %v", files, expected)
	}
}

func writeVectors(t *testing.T, vectors map[string][]step) {
	t.Helper()
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", " ")
	if err := encoder.Encode(vectors); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join("testdata", vectorFile), out.Bytes(), 0o666); err != nil {
		t.Fatal(err)
	}
}
