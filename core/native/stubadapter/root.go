package stubadapter

import (
	"context"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"companion-core/adapter"
	"companion-core/paritytest"
)

const (
	// Name is the folder of the adapter below adapters/.
	Name = "stub"
	// SaveGlob selects its saves.
	SaveGlob = "s-*.zip"
	// Package is the program inside a companion root.
	Package = "adapters/" + Name + "/releases/2/schema-2-native/fake.exe"
)

// baseSave is the content that every save starts from.
const baseSave = `{"schemaVersion":2,"adapterVersion":0,"game":"stubgame","generatedAt":"2020-02-01T00:00:00.0000000Z","source":null,` +
	`"session":{"day":1,"time":"08:00","location":"harbor","playtimeNote":null},` +
	`"character":{"level":1,"xp":5,"unspentPoints":0,"money":{"amount":1.25,"minorUnits":125,"minorUnitsPerUnit":100,"currency":"coin"},` +
	`"vitals":[{"name":"health","value":1}],"skills":[{"name":"Logic","value":1,"group":"Mind"},{"name":"Endurance","value":2,"group":"Body"}]},` +
	`"objectives":[{"id":"TASK.one","title":"one","status":"active","acquired":{"day":1,"time":"08:00"},"resolved":null,"subobjectives":[]}],` +
	`"inventory":{"owned":["coat","hat"],"equipped":["hat"],"highlights":[]},"extra":{"clock":{"slept":false},"case":{"clues":1}}}`

// SaveTime is when the game wrote the save of a minute.
func SaveTime(minute int) time.Time {
	return time.Date(2020, 1, 1, 10, 0, 0, 1234500, time.UTC).Add(time.Duration(minute) * time.Minute)
}

// Save returns the content of the save of a minute. The changes apply to a common digest.
func Save(t *testing.T, minute int, changes ...paritytest.Change) []byte {
	t.Helper()
	generated := time.Date(2020, 2, 1, 0, minute, 0, 0, time.UTC).Format(`"2006-01-02T15:04:05.0000000Z"`)
	return paritytest.Build(t, []byte(baseSave), append([]paritytest.Change{paritytest.Set("/generatedAt", generated)}, changes...))
}

// Clues changes the state that a save holds.
func Clues(count int) paritytest.Change {
	return paritytest.Set("/extra/case/clues", strconv.Itoa(count))
}

// Fault makes a step of the adapter go wrong.
func Fault(name string) paritytest.Change { return paritytest.Set("/fault", `"`+name+`"`) }

// During lets a file appear while the adapter dumps the save.
func During(from, to string) paritytest.Change {
	return paritytest.Set("/during", `[["`+from+`","`+to+`"]]`)
}

// Vanish removes a file or a folder while the adapter dumps the save.
func Vanish(name string) paritytest.Change { return During("", name) }

// Verdict makes the validator reject the digest ("rejected"), fail without a decision ("undecided"), take its time ("slow") or
// write a file ("announced").
func Verdict(name string) paritytest.Change {
	return paritytest.Set("/extra/verdict", `"`+name+`"`)
}

// Commands returns the dump and digest commands of adapter.json for a program.
func Commands(program string) map[string]any {
	return map[string]any{
		"dumpCommand": []string{program, Dump, "{save}", "{dump}"}, "dumpEntrypointIndex": 0,
		"digestCommand": []string{program, Digest, "-DumpPath", "{dump}", "-OutPath", "{digest}", "-AdapterVersion", "{adapterVersion}", "-SourceDomainId", "{sourceDomainId}",
			"-SaveName", "{saveName}", "-SavedAt", "{savedAt}", "-SourceLength", "{sourceLength}", "-SourceSha256", "{sourceSha256}"},
		"digestEntrypointIndex": 0,
	}
}

// NativeCommands returns every command of adapter.json for the program at Package.
func NativeCommands() map[string]any {
	commands := Commands("{artifactRoot}/fake.exe")
	commands["validatorCommand"], commands["validatorEntrypointIndex"] = []string{"{artifactRoot}/fake.exe", Validate}, 0
	return commands
}

// Install copies the test binary to a path.
func Install(t *testing.T, path string) {
	t.Helper()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(program)
	if err != nil {
		t.Fatal(err)
	}
	write(t, path, data, 0o777)
}

func write(t *testing.T, path string, data []byte, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, mode); err != nil {
		t.Fatal(err)
	}
}

// Configuration returns the content of adapter.json. A setting that is nil removes a member.
func Configuration(t *testing.T, saves string, settings ...map[string]any) []byte {
	t.Helper()
	config := map[string]any{
		"game": "stubgame", "adapterVersion": 2, "saveDirectory": saves, "saveGlob": SaveGlob, "maxSourceBytes": 1048576,
		"diffExcludePaths": []string{}, "ambientExtraPaths": []string{"/extra/clock"},
	}
	for _, setting := range settings {
		maps.Copy(config, setting)
	}
	maps.DeleteFunc(config, func(_ string, value any) bool { return value == nil })
	data, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// Root is a companion root with this adapter, for tests that call the packages of the core directly.
type Root struct {
	t    *testing.T
	Path string
}

// NewRoot makes a companion root without saves.
func NewRoot(t *testing.T) *Root {
	t.Helper()
	r := &Root{t: t, Path: t.TempDir()}
	Install(t, r.File(Package))
	if err := os.MkdirAll(r.File("saves"), 0o777); err != nil {
		t.Fatal(err)
	}
	r.Configure(nil)
	return r
}

// File returns the path of a file below the root.
func (r *Root) File(name string) string { return filepath.Join(r.Path, filepath.FromSlash(name)) }

// Write writes a file below the root.
func (r *Root) Write(name, content string) {
	r.t.Helper()
	write(r.t, r.File(name), []byte(content), 0o666)
}

// Configure writes adapter.json with changed settings.
func (r *Root) Configure(settings map[string]any) {
	r.t.Helper()
	r.Write("adapters/"+Name+"/adapter.json", string(Configuration(r.t, r.File("saves"), NativeCommands(), settings)))
}

// Save writes the save of a minute to a path below the root.
func (r *Root) Save(name string, minute int, changes ...paritytest.Change) {
	r.t.Helper()
	r.Write(name, string(Save(r.t, minute, changes...)))
	if err := os.Chtimes(r.File(name), SaveTime(minute), SaveTime(minute)); err != nil {
		r.t.Fatal(err)
	}
}

// Config resolves the configuration. It is closed when the test ends.
func (r *Root) Config() *adapter.Config {
	r.t.Helper()
	config, err := adapter.Resolve(context.Background(), r.Path, "")
	if err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(config.Close)
	return config
}
