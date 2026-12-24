package command

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"companion-core/adapter"
	j "companion-core/jsondoc"
	"companion-core/linktest"
	"companion-core/nativefs"
	"companion-core/paritytest"
	"companion-core/reply"
	"companion-core/stubadapter"
)

func TestAnEmptyInventoryIsAnOrdinaryChange(t *testing.T) {
	// The PowerShell core lost an empty set of items and could not compute the change.
	t.Parallel()
	f := newFixture(t)
	f.save("s-a.zip", 0)
	f.run("turn-context")
	f.save("s-b.zip", 5, set("/inventory/owned", "[]"), set("/inventory/equipped", "[]"))

	result := f.run("turn-context")

	if expected := `"inventory":{"gained":[],"lost":["coat","hat"],"equippedChanged":true}`; result.Exit != 0 || !strings.Contains(result.Stdout, expected) {
		t.Errorf("exit = %d, stderr = %s, stdout = %s", result.Exit, result.Stderr, result.Stdout)
	}
}

func TestAWrongCommandLineIsRefusedBeforeAnyWork(t *testing.T) {
	t.Parallel()
	for name, test := range map[string]struct {
		arguments []string
		expected  string
	}{
		"no command":         {nil, "usage: companion-core <turn-context|update|diff|last-eventful-span|watch|publish|settle|consumer> [options]\n"},
		"unknown command":    {[]string{"Turn-Context"}, "usage: companion-core <turn-context|update|diff|last-eventful-span|watch|publish|settle|consumer> [options]\n"},
		"unknown option":     {[]string{"turn-context", "-Peek"}, "companion-core turn-context: unknown argument \"-Peek\"\n"},
		"missing value":      {[]string{"update", "-Adapter"}, "companion-core update: -Adapter has no value\n"},
		"fraction":           {[]string{"last-eventful-span", "-MaxSaves", "2.5"}, "companion-core: -MaxSaves takes a whole number of at most 32 bits\n"},
		"too many hours":     {[]string{"last-eventful-span", "-MaxAgeHours", "2147483648"}, "companion-core: -MaxAgeHours takes a whole number of at most 32 bits\n"},
		"interval is a word": {[]string{"watch", "-IntervalSeconds", "x"}, "companion-core: -IntervalSeconds takes a whole number of at most 32 bits\n"},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			var stdout, stderr bytes.Buffer

			exit := Run(context.Background(), test.arguments, root, &stdout, &stderr)

			entries, err := os.ReadDir(root)
			if err != nil {
				t.Fatal(err)
			}
			if exit != 1 || stdout.Len() != 0 || stderr.String() != test.expected || len(entries) != 0 {
				t.Errorf("exit = %d, stdout = %q, stderr = %q, entries = %v", exit, stdout.String(), stderr.String(), entries)
			}
		})
	}
}

type brokenWriter struct{}

func (brokenWriter) Write([]byte) (int, error) { return 0, errors.New("the reader is gone") }

func TestAFailedWriteToStdoutTellsWhatWasConsumed(t *testing.T) {
	t.Parallel()
	source := `"sourceIdentity":{"domainId":"<domain>","saveFile":"s-a.zip","savedAt":"2020-01-01T10:00:00.0012345Z"},"generationTimestamp":"2020-02-01T00:00:00.0000000Z"`
	for name, test := range map[string]struct {
		prepare   [][]string
		arguments []string
		expected  string
		consumed  bool
	}{
		"turn-context": {nil, []string{"turn-context"},
			`[turn-context:delivery] {"outcomeClass":"delivery","consumptionState":"consumed","lockStage":null,` + source + `,"detail":"stdout-write-failed","warnings":[]}`, true},
		"publish": {[][]string{{"consumer", "-Owner", "runtime"}}, []string{"publish", "-Principal", principal},
			`[state-event:delivery] {"outcomeClass":"delivery","consumptionState":"consumed","lockStage":null,` + source + `,"detail":"stdout-write-failed","warnings":[]}`, true},
		"consumer": {nil, []string{"consumer", "-Owner", "runtime"},
			`[state-event:delivery] {"outcomeClass":"delivery","consumptionState":"none","lockStage":null,"sourceIdentity":null,"generationTimestamp":null,"detail":"stdout-write-failed","warnings":[]}`, false},
		"diff":               {[][]string{{"update"}}, []string{"diff"}, "get-diff: [emit] stdout-write-failed", false},
		"diff -Peek":         {[][]string{{"update"}}, []string{"diff", "-Peek"}, "get-diff: [emit] stdout-write-failed", false},
		"last-eventful-span": {nil, []string{"last-eventful-span"}, "find-span: [emit]", false},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			f := newFixture(t)
			f.save("s-a.zip", 0)
			for _, step := range test.prepare {
				if result := f.run(step[0], step[1:]...); result.Exit != 0 {
					t.Fatal(result.Stderr)
				}
			}
			f.stdout = brokenWriter{}

			result := f.run(test.arguments[0], test.arguments[1:]...)

			_, consumed := f.files["state/baseline.json"]
			if lines := strings.Split(result.Stderr, "\n"); result.Exit != 1 || !strings.Contains(strings.Join(lines, "|"), test.expected) || consumed != test.consumed {
				t.Errorf("exit = %d, consumed = %v, stderr = %s", result.Exit, consumed, result.Stderr)
			}
		})
	}
}

func TestAnInterruptedCommandClaimsNothing(t *testing.T) {
	t.Parallel()
	f := newFixture(t)
	f.save("s-a.zip", 0)
	f.run("consumer", "-Owner", "bridge")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var stdout, stderr bytes.Buffer

	turnExit := Run(ctx, []string{"turn-context"}, f.root, &stdout, &stderr)
	turnLine := stderr.String()
	f.run("consumer", "-Owner", "runtime")
	stderr.Reset()
	exit := Run(ctx, []string{"publish", "-Principal", principal}, f.root, &stdout, &stderr)

	expected := `[state-event:protocol] {"outcomeClass":"protocol","consumptionState":"unknown","lockStage":null,"sourceIdentity":null,"generationTimestamp":null,"detail":"attempt-result-invalid","warnings":[]}` + "\n"
	if exit != 1 || stdout.Len() > 0 || stderr.String() != expected || len(f.records()) > 0 {
		t.Errorf("exit = %d, stdout = %s, stderr = %s, records = %v", exit, &stdout, &stderr, f.records())
	}
	if turnExit != 1 || turnLine != strings.Replace(expected, "state-event", "turn-context", 1) {
		t.Errorf("a turn gives %d, %s", turnExit, turnLine)
	}
}

func TestACommandGivesUpOnASaveThatAnotherProcessKeepsProcessing(t *testing.T) {
	t.Parallel()
	f := newFixture(t)
	f.save("s-a.zip", 0)
	f.run("consumer", "-Owner", "runtime")
	f.run("consumer", "-Owner", "bridge", "-DeliveryConfirmed")
	release := f.hold("state/cycle.lock", private)
	defer release()
	diagnostic := `{"outcomeClass":"busy","consumptionState":"none","lockStage":"cycle","sourceIdentity":{"domainId":"<domain>","saveFile":"s-a.zip","savedAt":"2020-01-01T10:00:00.0012345Z"},` +
		`"generationTimestamp":null,"detail":"lock-timeout","warnings":[]}` + "\n"

	turn := f.run("turn-context")
	update := f.run("update")
	f.run("consumer", "-Owner", "runtime")
	publish := f.run("publish", "-Principal", principal)

	if turn.Exit != 1 || turn.Stderr != "[turn-context:busy] "+diagnostic {
		t.Errorf("turn-context: exit = %d, stderr = %s", turn.Exit, turn.Stderr)
	}
	if update.Exit != 1 || update.Stderr != "[busy] cycle-lock-timeout\n" {
		t.Errorf("update: exit = %d, stderr = %s", update.Exit, update.Stderr)
	}
	if publish.Exit != 1 || publish.Stderr != "[state-event:busy] "+diagnostic {
		t.Errorf("publish: exit = %d, stderr = %s", publish.Exit, publish.Stderr)
	}
}

// watchUntilDone lets a watcher run until it has processed the newest save, and returns the files that it left and what it
// printed.
func watchUntilDone(f *fixture) (files map[string]string, printed string) {
	f.t.Helper()
	f.configure()
	var output bytes.Buffer
	stop := startWatcher(f, &output)
	defer stop()
	deadline := time.Now().Add(time.Minute)
	for {
		if _, err := os.Stat(f.path("state/last-processed.json")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			f.t.Fatal("the watcher processed no save within a minute")
		}
		time.Sleep(50 * time.Millisecond)
	}
	stop()
	return withoutLocks(f.snapshot()), output.String()
}

func withoutLocks(files map[string]string) map[string]string {
	for name := range files {
		if strings.HasSuffix(name, ".lock") || strings.HasPrefix(name, ".tmp/") {
			delete(files, name)
		}
	}
	return files
}

// startWatcher starts a watcher whose output may be read after the returned function has stopped it.
func startWatcher(f *fixture, output *bytes.Buffer) func() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan int, 1)
	go func() {
		done <- Run(ctx, []string{"watch", "-CompanionRoot", f.root, "-IntervalSeconds", "2"}, f.root, output, output)
	}()
	stopped := false
	return func() {
		cancel()
		if !stopped {
			stopped = true
			if exit := <-done; exit != 0 {
				f.t.Errorf("the watcher ended with %d", exit)
			}
		}
	}
}

// updated returns the files that one refresh on demand leaves for the same save.
func updated(t *testing.T) map[string]string {
	t.Helper()
	f := newFixture(t)
	f.save("s-a.zip", 0, clues(7))
	if result := f.run("update"); result.Exit != 0 {
		t.Fatal(result.Stderr)
	}
	return withoutLocks(f.files)
}

// The vector is what the PowerShell watcher left and printed for the same save before its removal. It printed no warning,
// although the design asks the watcher and `update` to print the note about an absent baseline, and the Go watcher prints
// it. The text on the stdout of the PowerShell watcher is a warning of PowerShell itself about the names in a module.
func TestTheWatcherLeavesTheSameStateAsARefreshOnDemandAndThePowerShellWatcher(t *testing.T) {
	t.Parallel()
	var powershell struct{ Files map[string]string }
	paritytest.Read(t, "watch.json", &powershell)
	f := newFixture(t)
	f.save("s-a.zip", 0, clues(7))

	files, printed := watchUntilDone(f)

	if expected := updated(t); !reflect.DeepEqual(files, expected) {
		t.Errorf("files = %v, a refresh on demand leaves %v", files, expected)
	}
	if !reflect.DeepEqual(files, powershell.Files) {
		t.Errorf("files = %v, the PowerShell watcher left %v", files, powershell.Files)
	}
	if expected := "[warning] pipeline-baseline-absent\n"; printed != expected {
		t.Errorf("printed = %q, expected %q", printed, expected)
	}
}

func TestADiffNamesTheUpdateWhenTheCurrentDigestChangesDuringTheWait(t *testing.T) {
	t.Parallel()
	const current = "state/current.json"
	for name, test := range map[string]struct {
		change func(f *fixture)
		class  string
	}{
		"absent":        {func(f *fixture) { f.remove(current) }, "missing-current"},
		"damaged":       {func(f *fixture) { f.write(current, "{") }, "missing-current"},
		"other schema":  {func(f *fixture) { f.edit(current, paritytest.Set("/schemaVersion", "1")) }, "stale-current"},
		"other adapter": {func(f *fixture) { f.edit(current, paritytest.Set("/adapterVersion", "1")) }, "stale-current"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			// Arrange
			f := newFixture(t)
			f.save("s-a.zip", 0, verdict("announced"))
			f.run("update")
			const read = "adapters/stub/" + stubadapter.Announcement
			f.remove(read)
			release := f.hold("state/consume.lock", private)
			changed := make(chan bool, 1)
			go func() {
				defer release()
				// The receiver gets false if the wait or the change fails.
				defer close(changed)
				for range 1000 {
					if nativefs.IsFile(f.path(read)) {
						test.change(f)
						changed <- true
						return
					}
					time.Sleep(10 * time.Millisecond)
				}
			}()
			f.configure()
			var stdout, stderr bytes.Buffer

			// Act
			exit := Run(t.Context(), []string{"diff"}, f.root, &stdout, &stderr)

			// Assert
			if !<-changed {
				t.Fatal("the current digest did not change between the two reads of the command")
			}
			if want := "get-diff: [" + test.class + "] run companion-core update\n"; exit != 1 || stdout.Len() != 0 || stderr.String() != want {
				t.Errorf("the command gives %d, %q and %q", exit, &stdout, &stderr)
			}
		})
	}
}

func TestEveryCommandRefusesARootThatIsNoFolder(t *testing.T) {
	t.Parallel()
	folder := t.TempDir()
	absent, link := filepath.Join(folder, "absent"), filepath.Join(folder, "link")
	linktest.Junction(t, link, absent)
	for _, test := range []struct {
		arguments []string
		stderr    string
	}{
		{[]string{"update"}, "[config] invalid-companion-root\n"},
		{[]string{"watch"}, "[config] invalid-companion-root\n"},
		{[]string{"last-eventful-span"}, "find-span: [config]\n"},
		{[]string{"diff"}, "get-diff: [config] companion-root-invalid\n"},
		{[]string{"diff", "-Peek"}, "get-diff: [config] companion-root-invalid\n"},
		{[]string{"turn-context"}, refusedTurnRoot},
		{[]string{"publish", "-Principal", "p"}, refusedRoot},
		{[]string{"settle", "-LogicalOutboxId", "1", "-RecordSha256", "a", "-JournalId", "j", "-EventId", "e"}, refusedRoot},
		{[]string{"consumer", "-Owner", "runtime"}, refusedRoot},
	} {
		for _, root := range []string{absent, link, "relative"} {
			t.Run(strings.Join(test.arguments[:1], " ")+" in "+filepath.Base(root), func(t *testing.T) {
				// Arrange
				want := test.stderr
				if test.arguments[0] == "diff" && root == "relative" {
					want = "get-diff: [config] companion-root-not-fully-qualified\n"
				}
				ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
				defer cancel()
				var stdout, stderr bytes.Buffer

				// Act
				exit := Run(ctx, test.arguments, root, &stdout, &stderr)

				// Assert
				if exit != 1 || stdout.Len() != 0 || stderr.String() != want {
					t.Errorf("the command gives %d, %q and %q", exit, &stdout, &stderr)
				}
			})
		}
	}
}

func TestAnEmptyAdapterNameDoesNotCountAsOmitted(t *testing.T) {
	t.Parallel()
	unresolved := func(refused string) string {
		return strings.Replace(refused, reply.RootInvalid, string(adapter.ResolutionFailed), 1)
	}
	for _, test := range []struct {
		arguments []string
		stderr    string
	}{
		{[]string{"update"}, "[config] adapter-resolution-failed\n"},
		{[]string{"watch"}, "[config] adapter-resolution-failed\n"},
		{[]string{"last-eventful-span"}, "find-span: [config]\n"},
		{[]string{"diff"}, "get-diff: [config] adapter-configuration-invalid\n"},
		{[]string{"turn-context"}, unresolved(refusedTurnRoot)},
		{[]string{"publish", "-Principal", "p"}, unresolved(refusedRoot)},
	} {
		t.Run(test.arguments[0], func(t *testing.T) {
			t.Parallel()
			// Arrange
			f := newFixture(t)
			f.save("s-a.zip", 0)
			f.run("update")
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			var stdout, stderr bytes.Buffer

			// Act
			exit := Run(ctx, append(test.arguments, "-Adapter", ""), f.root, &stdout, &stderr)

			// Assert
			if exit != 1 || stdout.Len() != 0 || stderr.String() != test.stderr {
				t.Errorf("the command gives %d, %q and %q", exit, &stdout, &stderr)
			}
		})
	}
}

func TestTheWatcherRefusesAnInvalidConfigurationAtItsStart(t *testing.T) {
	t.Parallel()
	// Arrange
	f := newFixture(t)
	f.configure()
	f.write("adapters/stub/adapter.json", "{")
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	var stdout, stderr bytes.Buffer

	// Act
	exit := Run(ctx, []string{"watch"}, f.root, &stdout, &stderr)

	// Assert
	if exit != 1 || stdout.Len() != 0 || stderr.String() != "[config] adapter-config-invalid\n" || ctx.Err() != nil {
		t.Errorf("the command gives %d, %q and %q", exit, &stdout, &stderr)
	}
}

// TestTheExecutable runs the built program, because only it checks itself against the manifest of its checkout.
func TestTheExecutable(t *testing.T) {
	t.Parallel()
	checkout := t.TempDir()
	program := filepath.Join(checkout, "core", "companion-core.exe")
	build := exec.Command("go", "build", "-o", program, "companion-core")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, output)
	}
	run := func(arguments ...string) (int, string, string) {
		var stdout, stderr bytes.Buffer
		command := exec.Command(program, arguments...)
		command.Stdout, command.Stderr = &stdout, &stderr
		_ = command.Run()
		return command.ProcessState.ExitCode(), stdout.String(), stderr.String()
	}
	f := &fixture{t: t, root: checkout}
	refusal := "[installation] companion-core.exe does not match runtime/native/compiled-images.json: nothing was read or consumed; build it again with the go command in README.md\n"
	manifest := "runtime/native/compiled-images.json"
	pin := string(j.NewObject().Raw("core", j.NewObject().String("sha256", f.hash("core/companion-core.exe")).Bytes()).Bytes())
	for name, content := range map[string]string{
		"no manifest": "", "damaged": "{", "no pin": "{}", "other pin": `{"core":{"sha256":"` + strings.Repeat("0", 64) + `"}}`, "uppercase": strings.ToUpper(pin),
	} {
		if content != "" {
			f.write(manifest, content)
		}
		if exit, stdout, stderr := run("consumer", "-Owner", "runtime"); exit != 1 || stdout != "" || stderr != refusal {
			t.Errorf("%s: exit = %d, stdout = %q, stderr = %q", name, exit, stdout, stderr)
		}
	}
	if _, err := os.Stat(f.path("state")); !os.IsNotExist(err) {
		t.Errorf("a refused executable made a state folder: %v", err)
	}
	f.write(manifest, pin)

	exit, stdout, stderr := run("consumer", "-Owner", "runtime")

	if exit != 0 || stderr != "" || !strings.Contains(stdout, `"owner":"runtime"`) {
		t.Errorf("exit = %d, stdout = %q, stderr = %q", exit, stdout, stderr)
	}
	if _, err := os.Stat(f.path("state/consumer.json")); err != nil {
		t.Errorf("the executable did not use its own checkout as the companion root: %v", err)
	}
}
