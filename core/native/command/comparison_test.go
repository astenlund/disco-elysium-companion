package command

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"testing"

	j "companion-core/jsondoc"
	"companion-core/paritytest"
)

func (f *fixture) member(name, member string) string {
	f.t.Helper()
	document, err := j.Parse([]byte(f.read(name)), j.StateEvent)
	f.must(err)
	return document.Get(member).Str
}

func (f *fixture) hash(name string) string {
	f.t.Helper()
	sum := sha256.Sum256([]byte(f.read(name)))
	return hex.EncodeToString(sum[:])
}

const vectorFile = "scenarios.json"

// The reference vectors are what the PowerShell core printed and wrote for the same scenarios before its removal.
func TestTheCoreMatchesThePowerShellCore(t *testing.T) {
	var vectors map[string][]step
	paritytest.Read(t, vectorFile, &vectors)
	if len(vectors) != len(scenarios) {
		t.Errorf("there are vectors for %d scenarios, but %d scenarios", len(vectors), len(scenarios))
	}
	for _, name := range slices.Sorted(maps.Keys(scenarios)) {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			f := newFixture(t)

			scenarios[name](f)

			compare(t, vectors[name], f.steps, deliberate[name])
		})
	}
}

// compare requires equal steps, except for the listed differences.
func compare(t *testing.T, expected, actual []step, differences []difference) {
	t.Helper()
	if len(expected) != len(actual) {
		t.Fatalf("%d steps ran, but %d were expected", len(actual), len(expected))
	}
	for index := range expected {
		compareStep(t, index, expected[index], actual[index], differences)
	}
}

func compareStep(t *testing.T, index int, expected, actual step, differences []difference) {
	t.Helper()
	expected.Stdout = policyIDs.Replace(expected.Stdout)
	for _, difference := range differences {
		if !slices.Contains(difference.steps, index) {
			continue
		}
		if difference.change == nil {
			return
		}
		difference.change(&expected)
	}
	if !reflect.DeepEqual(expected, actual) {
		t.Errorf("step %d, %s:%s", index, expected.Run, describe(expected, actual))
	}
}

func describe(expected, actual step) string {
	text := ""
	add := func(what string, expected, actual any) {
		if !reflect.DeepEqual(expected, actual) {
			text += "\n  " + what + "\n    expected " + fmt.Sprintf("%q\n    actual   %q", expected, actual)
		}
	}
	add("run", expected.Run, actual.Run)
	add("exit", expected.Exit, actual.Exit)
	add("stdout", expected.Stdout, actual.Stdout)
	add("stderr", expected.Stderr, actual.Stderr)
	add("removed", expected.Removed, actual.Removed)
	files := maps.Clone(expected.Changed)
	if files == nil {
		files = map[string]string{}
	}
	maps.Copy(files, actual.Changed)
	for _, name := range slices.Sorted(maps.Keys(files)) {
		before, changedBefore := expected.Changed[name]
		after, changedAfter := actual.Changed[name]
		add(name, []any{changedBefore, before}, []any{changedAfter, after})
	}
	return text
}
