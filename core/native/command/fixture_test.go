package command

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"companion-core/paritytest"
	"companion-core/stubadapter"
)

const (
	adapterName = stubadapter.Name
	principal   = "S-1-5-21-1000-1001-1002-1003"
)

// step is what one command printed and what it changed in the files under the companion root.
type step struct {
	Run     string            `json:"run"`
	Exit    int               `json:"exit"`
	Stdout  string            `json:"stdout"`
	Stderr  string            `json:"stderr"`
	Changed map[string]string `json:"changed,omitempty"`
	Removed []string          `json:"removed,omitempty"`
}

// engine is one of the two cores.
type engine interface {
	// install puts the engine's adapter package into a companion root.
	install(f *fixture)
	// configure returns the members of adapter.json that only this engine reads or spells its own way.
	configure() map[string]any
	run(f *fixture, arguments []string) (exit int, stdout, stderr []byte)
}

// fixture is a companion root with the stub adapter.
type fixture struct {
	t    *testing.T
	root string
	// engines run the commands in turn.
	engines []engine
	// settings change adapter.json. A nil value removes a member. A rawConfig replaces the whole file.
	settings  map[string]any
	rawConfig *string
	steps     []step
	files     map[string]string
	names     *names
}

func newFixture(t *testing.T, engines ...engine) *fixture {
	t.Helper()
	f := &fixture{t: t, root: filepath.Join(t.TempDir(), "root"), engines: engines, settings: map[string]any{}, files: map[string]string{}}
	f.names = newNames(f.root, f.path("saves"))
	f.folder("saves")
	for _, engine := range engines {
		engine.install(f)
	}
	return f
}

func (f *fixture) path(name string) string { return filepath.Join(f.root, filepath.FromSlash(name)) }

func (f *fixture) must(err error) {
	f.t.Helper()
	if err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) folder(name string) {
	f.t.Helper()
	f.must(os.MkdirAll(f.path(name), 0o777))
}

func (f *fixture) write(name, content string) {
	f.t.Helper()
	f.must(os.MkdirAll(filepath.Dir(f.path(name)), 0o777))
	f.must(os.WriteFile(f.path(name), []byte(content), 0o666))
}

func (f *fixture) read(name string) string {
	f.t.Helper()
	data, err := os.ReadFile(f.path(name))
	f.must(err)
	return string(data)
}

func (f *fixture) remove(name string) {
	f.t.Helper()
	f.must(os.RemoveAll(f.path(name)))
}

// edit changes a JSON document in place.
func (f *fixture) edit(name string, changes ...paritytest.Change) {
	f.t.Helper()
	f.write(name, string(paritytest.Build(f.t, []byte(f.read(name)), changes)))
}

// replace replaces text that a file must hold.
func (f *fixture) replace(name, old, new string) {
	f.t.Helper()
	text := f.read(name)
	if !strings.Contains(text, old) {
		f.t.Fatalf("%s does not hold %s", name, old)
	}
	f.write(name, strings.ReplaceAll(text, old, new))
}

// record returns the name of the outbox record with a sequence.
func record(sequence int) string { return fmt.Sprintf("state/outbox/event-%016d.json", sequence) }

// Sharing modes for hold.
const (
	// readable lets others read a file but not replace or delete it.
	readable = syscall.FILE_SHARE_READ
	private  = 0
)

// hold keeps a file open until the returned function is called, so that a command cannot do more with it than the
// sharing mode allows.
func (f *fixture) hold(name string, share uint32) (release func()) {
	f.t.Helper()
	path, err := syscall.UTF16PtrFromString(f.path(name))
	f.must(err)
	handle, err := syscall.CreateFile(path, syscall.GENERIC_READ, share, nil, syscall.OPEN_ALWAYS, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	f.must(err)
	return func() { _ = syscall.CloseHandle(handle) }
}

// saveTime is when the game wrote the save of a minute.
func saveTime(minute int) time.Time { return stubadapter.SaveTime(minute) }

// save writes a save of a minute. The changes apply to a common digest, and its time follows the minute.
func (f *fixture) save(name string, minute int, changes ...paritytest.Change) {
	f.t.Helper()
	f.saveAt("saves/"+name, minute, changes...)
}

// saveAt writes a save to another place, from which the adapter can move it during a dump.
func (f *fixture) saveAt(path string, minute int, changes ...paritytest.Change) {
	f.t.Helper()
	content := stubadapter.Save(f.t, minute, changes...)
	f.write(path, string(content))
	f.must(os.Chtimes(f.path(path), saveTime(minute), saveTime(minute)))
	hash := sha256.Sum256(content)
	f.names.keep(hex.EncodeToString(hash[:]))
}

// day, clues and gone are changes that give a save something to report.
func day(number int) paritytest.Change {
	return paritytest.Set("/session/day", fmt.Sprint(number))
}

func clues(count int) paritytest.Change {
	return stubadapter.Clues(count)
}

func fault(name string) paritytest.Change {
	return stubadapter.Fault(name)
}

// during lets a file appear while the adapter dumps the save.
func during(from, to string) paritytest.Change {
	return stubadapter.During(from, to)
}

func verdict(name string) paritytest.Change {
	return stubadapter.Verdict(name)
}

// configure writes adapter.json for an engine.
func (f *fixture) configure(engine engine) {
	f.t.Helper()
	path := "adapters/" + adapterName + "/adapter.json"
	if f.rawConfig != nil {
		f.write(path, *f.rawConfig)
		return
	}
	data := stubadapter.Configuration(f.t, f.path("saves"), engine.configure(), f.settings)
	f.write(path, string(data))
}

// run runs a command on the companion root and records the step.
func (f *fixture) run(command string, options ...string) step {
	f.t.Helper()
	return f.runIn(f.root, command, options...)
}

// runIn runs a command with another companion root. An empty one leaves the option out.
func (f *fixture) runIn(root, command string, options ...string) step {
	f.t.Helper()
	engine := f.engines[len(f.steps)%len(f.engines)]
	f.configure(engine)
	arguments := []string{command}
	if root != "" {
		arguments = append(arguments, "-CompanionRoot", root)
	}
	exit, stdout, stderr := engine.run(f, append(arguments, options...))
	name := strings.Join(append([]string{command}, options...), " ")
	return f.observe(step{Run: f.names.replace(name), Exit: exit, Stdout: f.names.replace(string(stdout)), Stderr: f.names.replace(strings.ReplaceAll(string(stderr), "\r\n", "\n"))})
}

// observe adds a step with the changes of the files since the last one.
func (f *fixture) observe(result step) step {
	f.t.Helper()
	present := f.snapshot()
	for name, content := range present {
		if previous, ok := f.files[name]; !ok || previous != content {
			if result.Changed == nil {
				result.Changed = map[string]string{}
			}
			result.Changed[name] = content
		}
	}
	for _, name := range slices.Sorted(maps.Keys(f.files)) {
		if _, ok := present[name]; !ok {
			result.Removed = append(result.Removed, name)
		}
	}
	f.files = present
	f.steps = append(f.steps, result)
	return result
}

const (
	fenceLock = "state-extraction-v2-entry-fence.lock"
	// filler starts the names of files that only take up room. No snapshot lists them.
	filler = "filler-"
	// maximumText is the longest file that a snapshot holds as text.
	maximumText = 32768
)

// snapshot reads every file under state/ and names every file under .tmp/, whose content no later command reads.
func (f *fixture) snapshot() map[string]string {
	f.t.Helper()
	found := map[string]string{}
	for _, top := range []string{"state", ".tmp"} {
		err := filepath.WalkDir(f.path(top), func(path string, entry fs.DirEntry, err error) error {
			if errorsIsAbsent(err) || err == nil && (entry.Name() == fenceLock || strings.HasPrefix(entry.Name(), filler)) {
				return nil
			}
			if err != nil {
				return err
			}
			relative, err := filepath.Rel(f.root, path)
			if err != nil {
				return err
			}
			name := f.names.replace(filepath.ToSlash(relative))
			if entry.IsDir() {
				found[name+"/"] = ""
				return nil
			}
			found[name] = ""
			if top == "state" {
				// A file that the scenario itself holds cannot be read here.
				data, err := os.ReadFile(path)
				if err != nil {
					data = []byte("unreadable")
				}
				text := f.names.replace(string(data))
				if len(text) > maximumText {
					hash := sha256.Sum256([]byte(text))
					text = fmt.Sprintf("%d bytes with the digest %x", len(text), hash)
				}
				found[name] = text
			}
			return nil
		})
		f.must(err)
	}
	return found
}

func errorsIsAbsent(err error) bool { return err != nil && os.IsNotExist(err) }

// names replaces the values that differ between two runs of a scenario. Equal values get equal names, so a comparison
// still proves how the documents refer to each other.
type names struct {
	fixed   *strings.Replacer
	known   map[string]string
	counts  map[string]int
	literal map[string]bool
}

func newNames(root, saves string) *names {
	domain := sha256.Sum256([]byte(saves + "\x00" + stubadapter.SaveGlob))
	escaped, _ := json.Marshal(root)
	return &names{
		fixed: strings.NewReplacer(root, "<root>", filepath.ToSlash(root), "<root>", strings.Trim(string(escaped), `"`), "<root>",
			hex.EncodeToString(domain[:]), "<domain>"),
		known: map[string]string{}, counts: map[string]int{}, literal: map[string]bool{},
	}
}

// keep leaves a value as it is.
func (n *names) keep(value string) { n.literal[value] = true }

var (
	policyPattern = regexp.MustCompile(`"walkPolicyId":"([0-9a-f]{64})"`)
	hashPattern   = regexp.MustCompile(`[0-9a-f]{64}|[0-9a-f]{32}`)
	timePattern   = regexp.MustCompile(`20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9:.]{16}Z`)
)

func (n *names) replace(text string) string {
	text = n.fixed.Replace(text)
	for _, match := range policyPattern.FindAllStringSubmatch(text, -1) {
		n.keep(match[1])
	}
	text = hashPattern.ReplaceAllStringFunc(text, func(value string) string {
		if n.literal[value] {
			return value
		}
		if _, ok := n.known[value]; !ok {
			kind := map[int]string{64: "hash", 32: "token"}[len(value)]
			n.counts[kind]++
			n.known[value] = fmt.Sprintf("<%s-%d>", kind, n.counts[kind])
		}
		return n.known[value]
	})
	return timePattern.ReplaceAllStringFunc(text, func(value string) string {
		if strings.HasPrefix(value, "2020-") {
			return value
		}
		return "<now>"
	})
}

// goCore runs the commands of this package.
type goCore struct{}

func (goCore) install(f *fixture) { stubadapter.Install(f.t, f.path(stubadapter.Package)) }

func (goCore) configure() map[string]any { return stubadapter.NativeCommands() }

func (goCore) run(f *fixture, arguments []string) (int, []byte, []byte) {
	var stdout, stderr bytes.Buffer
	exit := Run(context.Background(), arguments, f.root, &stdout, &stderr)
	return exit, stdout.Bytes(), stderr.Bytes()
}
