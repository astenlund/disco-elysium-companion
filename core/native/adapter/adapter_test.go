package adapter

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"companion-core/containment"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/linktest"
	"companion-core/nativefs"
	"companion-core/validation"
)

// childMode is the first argument with which the test binary acts as a program of an adapter.
const childMode = "adapter-child"

func TestMain(m *testing.M) {
	if len(os.Args) > 2 && os.Args[1] == childMode {
		os.Exit(runChild(os.Args[2], os.Args[3:]))
	}
	os.Exit(m.Run())
}

func runChild(mode string, arguments []string) int {
	switch mode {
	case "write":
		return exitCode(os.WriteFile(arguments[0], []byte(strings.Join(arguments[1:], "|")), 0o666))
	case "flood":
		// More than a pipe holds, on both streams.
		text := strings.Repeat("x", 1<<20)
		_, outErr := io.WriteString(os.Stdout, text)
		_, errErr := io.WriteString(os.Stderr, text)
		return exitCode(errors.Join(outErr, errErr, os.WriteFile(arguments[0], nil, 0o666)))
	case "fail":
		return 7
	case "nothing":
		return 0
	case "sleep":
		_ = os.WriteFile(arguments[0], nil, 0o666)
		time.Sleep(time.Minute)
	case "parent":
		// The grandchild inherits the streams and outlives this process, unless the job ends it.
		grandchild := exec.Command(os.Args[0], childMode, "late", arguments[0]+".late")
		grandchild.Stdout, grandchild.Stderr = os.Stdout, os.Stderr
		return exitCode(errors.Join(grandchild.Start(), os.WriteFile(arguments[0], nil, 0o666)))
	case "late":
		time.Sleep(2 * time.Second)
		return exitCode(os.WriteFile(arguments[0], nil, 0o666))
	case "validate":
		return exitCode(validation.Serve(os.Stdin, os.Stdout, func(digest []byte) (bool, error) {
			switch string(digest) {
			case `{"die":1}`:
				os.Exit(9)
			case `{"hang":1}`:
				time.Sleep(time.Minute)
			}
			return string(digest) == `{"good":1}`, nil
		}))
	}
	return 0
}

func TestAProgramThatHasAlreadyEndedNeedsNoJob(t *testing.T) {
	t.Parallel()
	for mode, ended := range map[string]bool{"nothing": true, "sleep": false} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			command := exec.Command(os.Args[0], childMode, mode, filepath.Join(t.TempDir(), "started"))
			if err := command.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = command.Wait() }()
			defer func() { _ = command.Process.Kill() }()
			job, err := containment.NewJob("")
			if err != nil {
				t.Fatal(err)
			}
			if !ended {
				// Windows refuses every assignment to a closed job, so this program keeps running outside any job.
				if err := job.Close(); err != nil {
					t.Fatal(err)
				}
			} else {
				defer func() { _ = job.Close() }()
			}

			var result error
			err = command.Process.WithHandle(func(handle uintptr) {
				if ended {
					_, _ = syscall.WaitForSingleObject(syscall.Handle(handle), 10_000)
				}
				result = contain(job, syscall.Handle(handle))
			})

			if err != nil || (result == nil) != ended {
				t.Errorf("handle = %v, result = %v, the program had ended: %v", err, result, ended)
			}
		})
	}
}

func exitCode(err error) int {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 3
	}
	return 0
}

// shorten sets the time limit of the adapter's programs for one test.
func shorten(t *testing.T, limit time.Duration) {
	t.Helper()
	previous := CommandTimeout
	CommandTimeout = limit
	t.Cleanup(func() { CommandTimeout = previous })
}

func dumping(t *testing.T, mode string, more ...string) (*Config, SaveCopy) {
	t.Helper()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	config := &Config{AdapterDirectory: directory, Acquisition: &Acquisition{dumpCommand: append([]string{program, childMode, mode, "{dump}"}, more...)}}
	return config, SaveCopy{Path: filepath.Join(directory, "a save.zip"), DumpPath: filepath.Join(directory, "a dump.json")}
}

func TestACommandReportsHowItEnded(t *testing.T) {
	for _, test := range []struct{ mode, want string }{
		{"write", ""}, {"flood", ""}, {"fail", "command-exit-nonzero"}, {"nothing", "promised-output-missing"}, {"sleep", "command-timeout"},
	} {
		t.Run(test.mode, func(t *testing.T) {
			if test.mode == "sleep" {
				shorten(t, 500*time.Millisecond)
			}
			config, save := dumping(t, test.mode)

			err := config.Dump(t.Context(), save)

			if got := reasonOf(err); got != test.want {
				t.Errorf("the result is %q", got)
			}
		})
	}
}

func reasonOf(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func TestACommandGetsItsArgumentsUnchanged(t *testing.T) {
	letter := string(rune(0xe5))
	config, save := dumping(t, "write", `a "quoted" word\`, "", "{save}", letter)
	if err := config.Dump(t.Context(), save); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(save.DumpPath)
	if want := strings.Join([]string{`a "quoted" word\`, "", save.Path, letter}, "|"); err != nil || string(data) != want {
		t.Errorf("the arguments are %q, %v", data, err)
	}
}

func TestACommandThatCannotStartSaysSo(t *testing.T) {
	config, save := dumping(t, "write")
	for _, program := range []string{filepath.Join(config.AdapterDirectory, "absent.exe"), "no-such-program-anywhere", `.\absent.exe`} {
		config.Acquisition.dumpCommand[0] = program
		if got := reasonOf(config.Dump(t.Context(), save)); got != "command-start-failed" {
			t.Errorf("%s: the result is %q", program, got)
		}
	}
}

func TestACancelledCommandEndsAtOnce(t *testing.T) {
	config, save := dumping(t, "sleep")
	ctx, cancel := context.WithCancel(t.Context())
	go func() {
		for !nativefs.IsFile(save.DumpPath) && ctx.Err() == nil {
			time.Sleep(10 * time.Millisecond)
		}
		cancel()
	}()
	began := time.Now()

	err := config.Dump(ctx, save)

	if !errors.Is(err, context.Canceled) || time.Since(began) > 30*time.Second {
		t.Errorf("the result after %v is %v", time.Since(began), err)
	}
}

func TestACommandLeavesNoProgramBehind(t *testing.T) {
	config, save := dumping(t, "parent")
	if err := config.Dump(t.Context(), save); err != nil {
		t.Fatal(err)
	}
	// The grandchild writes its file after two seconds if it still lives.
	time.Sleep(3 * time.Second)
	if nativefs.IsFile(save.DumpPath + ".late") {
		t.Error("a program that the command started lived on")
	}
}

func TestAValidatorThatFailsNeverCountsAsARejection(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, digest := range []string{`{"die":1}`, `{"hang":1}`} {
		t.Run(digest, func(t *testing.T) {
			v, err := startValidator(t.Context(), []string{program, childMode, "validate"}, t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer v.close()
			for digest, want := range map[string]bool{`{"good":1}`: true, `{"bad":1}`: false} {
				if accepted, err := v.accepts([]byte(digest)); err != nil || accepted != want {
					t.Errorf("%s: %v, %v", digest, accepted, err)
				}
			}
			shorten(t, time.Second)
			if _, err := v.accepts([]byte(digest)); err == nil {
				t.Error("a validator that gave no answer decided")
			}
			if _, err := v.accepts([]byte(`{"good":1}`)); err == nil {
				t.Error("a validator that failed answered again")
			}
			if v.runs(v.arguments, v.directory) {
				t.Error("a validator that failed can be taken over")
			}
		})
	}
	for _, mode := range []string{"fail", "nothing"} {
		if v, err := startValidator(t.Context(), []string{program, childMode, mode}, t.TempDir()); err == nil {
			v.close()
			t.Errorf("%s: a program that does not greet became a validator", mode)
		}
	}
}

func TestNoValidatorStartsAfterTheEndOfTheContext(t *testing.T) {
	// Arrange
	ctx, cancel := context.WithCancel(t.Context())
	cancel()

	// Act
	_, err := startValidator(ctx, []string{"no such program"}, t.TempDir())

	// Assert
	if !errors.Is(err, context.Canceled) {
		t.Errorf("the result is %v", err)
	}
}

func TestTheEndOfTheContextEndsTheStartOfASilentValidator(t *testing.T) {
	// Arrange
	i := installed(t)
	started := filepath.ToSlash(filepath.Join(t.TempDir(), "started"))
	i.settings["validatorCommand"] = `["{artifactRoot}\\adapter.exe","` + childMode + `","sleep","` + started + `"]`
	i.write()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go func() {
		defer cancel()
		for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline) && !nativefs.IsFile(started); {
			time.Sleep(10 * time.Millisecond)
		}
	}()
	begin := time.Now()

	// Act
	config, err := Resolve(ctx, i.root, "")

	// Assert
	if config != nil || !errors.Is(err, context.Canceled) || !nativefs.IsFile(started) {
		t.Errorf("the result is %v and %v", config, err)
	}
	// The silent program ends by itself after a minute.
	if passed := time.Since(begin); passed > 40*time.Second {
		t.Errorf("the start took %v", passed)
	}
}

func TestASaveFolderThatIsALinkCountsOnlyWhileItsTargetExists(t *testing.T) {
	// Arrange
	i := installed(t)
	target, link := filepath.Join(t.TempDir(), "target"), filepath.Join(t.TempDir(), "link")
	if err := os.Mkdir(target, 0o777); err != nil {
		t.Fatal(err)
	}
	linktest.Junction(t, link, target)
	i.settings["saveDirectory"] = quote(link)
	i.write()
	resolve := func() error {
		config, err := Resolve(t.Context(), i.root, "")
		if config != nil {
			config.Close()
		}
		return err
	}

	// Act
	present := resolve()
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	absent := resolve()

	// Assert
	if present != nil || !errors.Is(absent, ConfigInvalid) {
		t.Errorf("the results are %v and %v", present, absent)
	}
}

// installation is a companion root with one valid adapter.
type installation struct {
	t         *testing.T
	root      string
	directory string
	settings  map[string]string
}

func installed(t *testing.T) *installation {
	t.Helper()
	return installedAt(t, t.TempDir())
}

func installedAt(t *testing.T, root string) *installation {
	t.Helper()
	i := &installation{t: t, root: root, directory: filepath.Join(root, "adapters", "stub")}
	artifacts := filepath.Join(i.directory, "releases", "2", fmt.Sprintf("schema-%d-native", digests.SchemaVersion))
	for _, directory := range []string{artifacts, filepath.Join(root, "saves")} {
		if err := os.MkdirAll(directory, 0o777); err != nil {
			t.Fatal(err)
		}
	}
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(program)
	if err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string][]byte{"adapter.exe": data, "script.ps1": nil, "script.txt": nil} {
		if err := os.WriteFile(filepath.Join(artifacts, name), content, 0o777); err != nil {
			t.Fatal(err)
		}
	}
	entry := `{artifactRoot}\\adapter.exe`
	i.settings = map[string]string{
		"game": `"stubgame"`, "adapterVersion": "2", "saveDirectory": quote(filepath.Join(root, "saves")), "saveGlob": `"*.zip"`, "maxSourceBytes": "100",
		"dumpCommand": `["` + entry + `","{save}","{dump}"]`, "dumpEntrypointIndex": "0",
		"digestCommand":         `["` + entry + `","{dump}","{digest}","{adapterVersion}","{sourceDomainId}","{saveName}","{savedAt}","{sourceLength}","{sourceSha256}"]`,
		"digestEntrypointIndex": "0",
		"validatorCommand":      `["` + entry + `","` + childMode + `","validate"]`, "validatorEntrypointIndex": "0",
		"diffExcludePaths": `["/extra/b","/extra/a"]`, "ambientExtraPaths": `["/extra/c"]`,
	}
	return i
}

func quote(text string) string { return string(j.AppendString(nil, text)) }

func (i *installation) write() {
	i.t.Helper()
	var members []string
	for _, name := range vocabulary {
		if value, ok := i.settings[name]; ok {
			members = append(members, `"`+name+`":`+value)
		}
	}
	for name, value := range i.settings {
		if !slices.Contains(vocabulary, name) {
			members = append(members, `"`+name+`":`+value)
		}
	}
	i.writeRaw("{" + strings.Join(members, ",") + "}")
}

func (i *installation) writeRaw(content string) {
	i.t.Helper()
	if err := os.WriteFile(filepath.Join(i.directory, configurationFile), []byte(content), 0o666); err != nil {
		i.t.Fatal(err)
	}
}

func TestResolveAdmitsOnlyACompleteConfiguration(t *testing.T) {
	const removed = ""
	for name, test := range map[string]struct {
		setting, value string
		want           error
	}{
		"complete":                    {"game", `"stubgame"`, nil},
		"no exclusions":               {"diffExcludePaths", removed, nil},
		"a script":                    {"dumpCommand", `["pwsh","-NoProfile","-File","{artifactRoot}\\script.ps1","{save}","{dump}"]`, ConfigInvalid},
		"another member":              {"other", "1", ConfigInvalid},
		"no game":                     {"game", removed, ConfigInvalid},
		"an empty game":               {"game", `""`, ConfigInvalid},
		"a version in quotes":         {"adapterVersion", `"2"`, ConfigInvalid},
		"a fractional version":        {"adapterVersion", "2.5", ConfigInvalid},
		"another version":             {"adapterVersion", "3", ReleaseCorrupt},
		"a relative save folder":      {"saveDirectory", `"saves"`, ConfigInvalid},
		"an absent save folder":       {"saveDirectory", `"C:\\no\\such\\folder\\anywhere"`, ConfigInvalid},
		"no size limit":               {"maxSourceBytes", removed, ConfigInvalid},
		"a size limit of zero":        {"maxSourceBytes", "0", ConfigInvalid},
		"the largest size limit":      {"maxSourceBytes", "9223372036854775807", ConfigInvalid},
		"an empty command":            {"dumpCommand", "[]", ConfigInvalid},
		"a command that is a text":    {"dumpCommand", `"x"`, ConfigInvalid},
		"a number in a command":       {"dumpCommand", `["{artifactRoot}\\adapter.exe","{save}","{dump}",1]`, ConfigInvalid},
		"a missing placeholder":       {"dumpCommand", `["{artifactRoot}\\adapter.exe","{save}"]`, ConfigInvalid},
		"an unknown placeholder":      {"dumpCommand", `["{artifactRoot}\\adapter.exe","{save}","{dump}","{Save}"]`, ConfigInvalid},
		"a stray brace":               {"dumpCommand", `["{artifactRoot}\\adapter.exe","{save}","{dump}","}"]`, ConfigInvalid},
		"a save for the validator":    {"validatorCommand", `["{artifactRoot}\\adapter.exe","{save}"]`, ConfigInvalid},
		"an entry point past the end": {"dumpEntrypointIndex", "9", ConfigInvalid},
		"a negative entry point":      {"dumpEntrypointIndex", "-1", ConfigInvalid},
		"an entry point outside":      {"dumpCommand", `["{artifactRoot}\\..\\adapter.exe","{save}","{dump}"]`, ConfigInvalid},
		"an entry point elsewhere":    {"dumpCommand", `["C:\\adapter.exe","{artifactRoot}","{save}","{dump}"]`, ConfigInvalid},
		"an absent entry point":       {"dumpCommand", `["{artifactRoot}\\absent.exe","{save}","{dump}"]`, ReleaseCorrupt},
		"a validator that ends":       {"validatorCommand", `["{artifactRoot}\\adapter.exe","` + childMode + `","fail"]`, ReleaseCorrupt},
		"no validator":                {"validatorCommand", removed, ConfigInvalid},
		"an exclusion of everything":  {"diffExcludePaths", `["/extra"]`, ConfigInvalid},
		"an exclusion elsewhere":      {"diffExcludePaths", `["/character/xp"]`, ConfigInvalid},
		"an array index":              {"diffExcludePaths", `["/extra/a/0"]`, ConfigInvalid},
		"a wrong escape":              {"diffExcludePaths", `["/extra/a~2"]`, ConfigInvalid},
		"digits and a line feed":      {"diffExcludePaths", `["/extra/1\n"]`, nil},
		"a repeated exclusion":        {"diffExcludePaths", `["/extra/a","/extra/a"]`, ConfigInvalid},
		"an exclusion that is a text": {"diffExcludePaths", `"/extra/a"`, ConfigInvalid},
		"an ambient array index":      {"ambientExtraPaths", `["/extra/7/a"]`, ConfigInvalid},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			i := installed(t)
			if test.value == removed {
				delete(i.settings, test.setting)
			} else {
				i.settings[test.setting] = test.value
			}
			i.write()

			config, err := Resolve(t.Context(), i.root, "")

			if config != nil {
				config.Close()
			}
			if !errors.Is(err, test.want) {
				t.Errorf("the result is %v instead of %v", err, test.want)
			}
		})
	}
}

func TestThePackageOfTheSmallestVersionIsFound(t *testing.T) {
	i := installed(t)
	const smallest = "-9223372036854775808"
	releases := filepath.Join(i.directory, "releases")
	if err := os.Rename(filepath.Join(releases, "2"), filepath.Join(releases, smallest)); err != nil {
		t.Fatal(err)
	}
	i.settings["adapterVersion"] = smallest
	i.write()
	config, err := Resolve(t.Context(), i.root, "")
	if err != nil {
		t.Fatal(err)
	}
	config.Close()
}

func TestAnInvalidConfigurationStartsNoValidator(t *testing.T) {
	i := installed(t)
	i.settings["maxSourceBytes"] = "0"
	i.settings["validatorCommand"] = `["{artifactRoot}\\adapter.exe","` + childMode + `","fail"]`
	i.write()
	if _, err := Resolve(t.Context(), i.root, ""); !errors.Is(err, ConfigInvalid) {
		t.Errorf("the result is %v", err)
	}
}

func TestAScriptNeedsItsOwnIndexAndExtension(t *testing.T) {
	command := func(script string) string {
		return `["pwsh","-NoProfile","-File","{artifactRoot}\\` + script + `","{save}","{dump}"]`
	}
	for _, test := range []struct {
		command, index string
		want           error
	}{{command("script.ps1"), "3", nil}, {command("script.txt"), "3", ConfigInvalid}, {strings.Replace(command("script.ps1"), "-NoProfile", "-noprofile", 1), "3", ConfigInvalid}} {
		i := installed(t)
		i.settings["dumpCommand"], i.settings["dumpEntrypointIndex"] = test.command, test.index
		i.write()
		config, err := Resolve(t.Context(), i.root, "")
		if config != nil {
			config.Close()
		}
		if !errors.Is(err, test.want) {
			t.Errorf("%s: the result is %v", test.command, err)
		}
	}
}

// hold keeps adapter.json open without sharing it.
func (i *installation) hold() (release func()) {
	i.t.Helper()
	path, err := syscall.UTF16PtrFromString(filepath.Join(i.directory, configurationFile))
	if err != nil {
		i.t.Fatal(err)
	}
	handle, err := syscall.CreateFile(path, syscall.GENERIC_READ, 0, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		i.t.Fatal(err)
	}
	return func() { _ = syscall.CloseHandle(handle) }
}

func TestResolveFindsOnlyOneAdapter(t *testing.T) {
	i := installed(t)
	i.write()
	resolves := func(name string, want error) {
		t.Helper()
		config, err := Resolve(t.Context(), i.root, name)
		if config != nil {
			if config.AdapterName != "stub" {
				t.Errorf("%q: the name is %q", name, config.AdapterName)
			}
			config.Close()
		}
		if !errors.Is(err, want) {
			t.Errorf("%q: the result is %v", name, err)
		}
	}
	resolves("", nil)
	resolves("STUB", nil)
	for _, name := range []string{"other", ".", "..", `..\stub`, "a/stub"} {
		resolves(name, ResolutionFailed)
	}
	if err := os.Mkdir(filepath.Join(i.root, "adapters", "second"), 0o777); err != nil {
		t.Fatal(err)
	}
	resolves("", ResolutionFailed)
	resolves("stub", nil)
	resolves("second", ResolutionFailed)
	release := i.hold()
	resolves("stub", ResolutionFailed)
	release()
	resolves("stub", nil)
	i.writeRaw(strings.Repeat(" ", j.Config.Bytes+1))
	resolves("stub", ConfigInvalid)
	i.writeRaw("{")
	resolves("stub", ConfigInvalid)
	if _, err := Resolve(t.Context(), "relative", ""); !errors.Is(err, ResolutionFailed) {
		t.Errorf("a relative root gives %v", err)
	}
}

func TestStateNeedsNoSaveFolder(t *testing.T) {
	i := installed(t)
	i.settings["saveDirectory"], i.settings["dumpCommand"] = `"C:\\no\\such\\folder\\anywhere"`, "[]"
	i.write()
	config, err := ResolveForState(i.root, "")
	if err != nil {
		t.Fatal(err)
	}
	defer config.Close()
	if config.Acquisition != nil {
		t.Error("the configuration offers to process saves")
	}
}

func TestRenewTakesTheRunningValidatorOver(t *testing.T) {
	// Arrange
	i := installed(t)
	i.write()
	first, err := Resolve(t.Context(), i.root, "")
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	running := first.validator

	// Act
	i.writeRaw("{")
	_, damaged := first.Renew(t.Context())
	kept := first.validator == running
	unchanged, changeErr := first.Unchanged()
	i.settings["game"] = `"another"`
	i.write()
	second, err := first.Renew(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()

	// Assert
	if !errors.Is(damaged, ConfigInvalid) || !kept || unchanged || changeErr != nil {
		t.Errorf("a failed renewal gives %v, kept = %v, unchanged = %v, %v", damaged, kept, unchanged, changeErr)
	}
	if second.validator != running || first.validator != nil || second.Game != "another" {
		t.Errorf("the new configuration did not take the validator over")
	}
	digest, err := j.Parse([]byte(`{"adapterVersion":2,"game":"stubgame","source":{"domainId":"`+first.SourceDomainID+`"}}`), j.Digest)
	if err != nil {
		t.Fatal(err)
	}
	if err := first.Admit(digest); err == nil || errors.Is(err, ErrRejected) {
		t.Errorf("the old configuration decided: %v", err)
	}
	if err := second.Admit(digest); !errors.Is(err, ErrRejected) {
		t.Errorf("a digest of another game gives %v", err)
	}
}

func TestTheWalkPolicyDependsOnTheRulesAndNotOnTheirOrder(t *testing.T) {
	id := walkPolicyID([]string{"/extra/a", "/extra/b"}, []string{"/extra/c"})
	if id != walkPolicyID([]string{"/extra/b", "/extra/a"}, []string{"/extra/c"}) {
		t.Error("the order changes the identifier")
	}
	for _, other := range [][2][]string{{{"/extra/a"}, {"/extra/b", "/extra/c"}}, {{"/extra/a", "/extra/b"}, nil}, {{"/extra/a", "/extra/b", "/extra/c"}, nil}} {
		if id == walkPolicyID(other[0], other[1]) {
			t.Errorf("%v has the same identifier", other)
		}
	}
}

func TestARootThatIsTooLongIsNamedAsTheCause(t *testing.T) {
	const folder = `\adapters\stub`
	const script = `["pwsh","-NoProfile","-File","{artifactRoot}\\script.ps1",`
	scripts := func(i *installation) {
		for _, name := range []string{"dump", "digest", "validator"} {
			command := i.settings[name+"Command"]
			i.settings[name+"Command"] = script + command[strings.Index(command, ",")+1:]
			i.settings[name+"EntrypointIndex"] = "3"
		}
	}
	for name, test := range map[string]struct {
		// length is that of the root with the suffix.
		length int
		suffix string
		change func(i *installation)
		want   error
	}{
		"the longest executable path": {259, folder + `\releases\2\schema-2-native\adapter.exe`, nil, nil},
		"a longer executable path":    {260, folder + `\releases\2\schema-2-native\adapter.exe`, nil, RootTooLong},
		// The folder is not refused, so the validator starts. The empty script ends without an answer.
		"the longest working folder": {258, folder, scripts, ReleaseCorrupt},
		"a longer working folder":    {259, folder, scripts, RootTooLong},
	} {
		t.Run(name, func(t *testing.T) {
			base := t.TempDir()
			root := filepath.Join(base, strings.Repeat("r", test.length-len(test.suffix)-len(base)-1))
			i := installedAt(t, root)
			if test.change != nil {
				test.change(i)
			}
			i.write()

			config, err := Resolve(t.Context(), root, "")

			if config != nil {
				config.Close()
			}
			if !errors.Is(err, test.want) {
				t.Errorf("the result is %v", err)
			}
		})
	}
}
