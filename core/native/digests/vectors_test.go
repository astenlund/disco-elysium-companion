package digests

import (
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"testing"

	j "companion-core/jsondoc"
	"companion-core/paritytest"
)

// vectors holds the answers that the retired PowerShell core gave for synthetic documents.
type vectors struct {
	Bases     map[string]json.RawMessage
	Documents []struct {
		Base    string
		Changes []paritytest.Change
		Valid   bool
	}
	Comparisons []struct {
		Name              string
		Baseline, Target  []paritytest.Change
		Excluded, Ambient []string
		Error, Diff       *string
		Unused            []string
		Uneventful        bool
	}
}

func readVectors(t *testing.T) vectors {
	t.Helper()
	var result vectors
	paritytest.Read(t, "vectors.json", &result)
	if len(result.Documents) == 0 || len(result.Comparisons) == 0 {
		t.Fatal("the vectors are empty")
	}
	return result
}

func TestDocumentRulesMatchThePowerShellCore(t *testing.T) {
	all := readVectors(t)
	for _, item := range all.Documents {
		data := paritytest.Build(t, all.Bases[item.Base], item.Changes)
		read := ReadDiff
		if item.Base == "digest" {
			read = ReadDigest
		}
		if _, err := read(data); (err == nil) != item.Valid || err != nil && !errors.Is(err, j.ErrInvalid) {
			t.Errorf("%s %s: err = %v, expected valid = %v", item.Base, paritytest.Describe(item.Changes), err, item.Valid)
		}
	}
}

func TestASessionChangeHasAChange(t *testing.T) {
	for name, test := range map[string]struct {
		changes []paritytest.Change
		valid   bool
	}{
		"nothing changed": {[]paritytest.Change{paritytest.Set("/sessionChange/to", `{"day":1,"time":"08:09"}`), paritytest.Set("/sessionChange/locationChanged", "false")}, false},
		"only the place":  {[]paritytest.Change{paritytest.Set("/sessionChange/to", `{"day":1,"time":"08:09"}`)}, true},
		"only the clock":  {[]paritytest.Change{paritytest.Set("/sessionChange/locationChanged", "false")}, true},
	} {
		t.Run(name, func(t *testing.T) {
			// Arrange
			document := paritytest.Build(t, readVectors(t).Bases["diff"], test.changes)

			// Act
			_, err := ReadDiff(document)

			// Assert
			if (err == nil) != test.valid || err != nil && !errors.Is(err, j.ErrInvalid) {
				t.Errorf("the diff gives %v", err)
			}
		})
	}
}

func TestTheDiffOfTheDeepestDigestIsValid(t *testing.T) {
	// Arrange
	base := readVectors(t).Bases["digest"]
	deep := paritytest.Set("/extra/deep", strings.Repeat("[", 60)+strings.Repeat("]", 60))
	baseline, target := mustDigest(t, paritytest.Build(t, base, nil)), mustDigest(t, paritytest.Build(t, base, []paritytest.Change{deep}))

	// Act
	diff, _, err := Compare(baseline, target, nil)

	// Assert
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ReadDiff(diff.Raw); err != nil {
		t.Errorf("the diff gives %v", err)
	}
}

func TestASourceHasNoOtherMembers(t *testing.T) {
	all := readVectors(t)
	if _, err := ReadDiff(paritytest.Build(t, all.Bases["diff"], []paritytest.Change{paritytest.Set("/currentSource/unexpected", "1")})); !errors.Is(err, j.ErrInvalid) {
		t.Errorf("a diff gives %v", err)
	}
	if _, err := ReadDigest(paritytest.Build(t, all.Bases["digest"], []paritytest.Change{paritytest.Set("/source/unexpected", "1")})); !errors.Is(err, j.ErrInvalid) {
		t.Errorf("a digest gives %v", err)
	}
}

func TestComparisonMatchesThePowerShellCore(t *testing.T) {
	all := readVectors(t)
	for _, item := range all.Comparisons {
		t.Run(item.Name, func(t *testing.T) {
			var baseline *j.Value
			if item.Baseline != nil {
				baseline = mustDigest(t, paritytest.Build(t, all.Bases["digest"], item.Baseline))
			}
			target := mustDigest(t, paritytest.Build(t, all.Bases["digest"], item.Target))
			diff, unused, err := Compare(baseline, target, item.Excluded)
			if item.Error != nil {
				if !errors.Is(err, ErrIncompatible) {
					t.Fatalf("err = %v, expected %v", err, ErrIncompatible)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			expected := *item.Diff
			if item.Name == "skill changes" {
				// The PowerShell core called a skill that only one digest has an unrepresented change, against the design.
				expected = strings.Replace(expected, `"hasUnrepresentedChanges":true`, `"hasUnrepresentedChanges":false`, 1)
			}
			if string(diff.Raw) != expected {
				t.Errorf("diff\n%s\nexpected\n%s", diff.Raw, expected)
			}
			// The PowerShell warning list was sorted; the order here is the configuration's.
			if slices.Sort(unused); !slices.Equal(unused, item.Unused) {
				t.Errorf("unused = %v, expected %v", unused, item.Unused)
			}
			// The PowerShell core took a change of the clock, the day or the place for progress, against the design.
			corrected := []string{"session day", "session time", "session location", "ambient with session"}
			if expected := item.Uneventful || slices.Contains(corrected, item.Name); Uneventful(diff, item.Ambient) != expected {
				t.Errorf("uneventful = %v", !expected)
			}
			if err := RequireSemantics(diff, baseline, target, item.Excluded); err != nil {
				t.Error(err)
			}
		})
	}
}

func mustDigest(t *testing.T, data []byte) *j.Value {
	t.Helper()
	digest, err := ReadDigest(data)
	if err != nil {
		t.Fatalf("%v: %s", err, data)
	}
	return digest
}

func TestEquippedAndHighlightedItemsCompareAsSets(t *testing.T) {
	// The PowerShell core compared these arrays in order; the state extraction design compares them as sets.
	base := readVectors(t).Bases["digest"]
	baseline := mustDigest(t, base)
	target := mustDigest(t, paritytest.Build(t, base, []paritytest.Change{paritytest.Set("/inventory/equipped", `["hat","coat"]`), paritytest.Set("/inventory/highlights", `["pen","hat"]`)}))
	diff, _, err := Compare(baseline, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	if diff.Get("hasChanges").Kind != j.False || diff.Get("hasUnrepresentedChanges").Kind != j.False {
		t.Errorf("reordered sets changed the diff: %s", diff.Raw)
	}
}

func TestAnExclusionDoesNotReachIntoAnObjectThatOnlyOneDigestHas(t *testing.T) {
	// Arrange
	base := readVectors(t).Bases["digest"]
	baseline := mustDigest(t, base)
	target := mustDigest(t, paritytest.Build(t, base, []paritytest.Change{paritytest.Set("/extra/added", `{"noise":1,"empty":{}}`)}))

	// Act
	diff, unused, err := Compare(baseline, target, []string{"/extra/added/noise"})

	// Assert
	if err != nil {
		t.Fatal(err)
	}
	if want := `[{"path":"/extra/added","fromPresent":false,"toPresent":true,"from":null,"to":{"noise":1,"empty":{}}}]`; string(diff.Get("extraChanges").Raw) != want {
		t.Errorf("the changes are %s", diff.Get("extraChanges").Raw)
	}
	if len(unused) != 0 || diff.Get("hasUnrepresentedChanges").Kind != j.False {
		t.Errorf("unused = %v, diff = %s", unused, diff.Raw)
	}
}

// TestSubobjectivesOfDifferentParentsStayApart uses ids that hold the character which separates a parent from its child in
// the composite key.
func TestSubobjectivesOfDifferentParentsStayApart(t *testing.T) {
	separator := string(rune(0))
	entry := func(id string, children any) map[string]any {
		return map[string]any{"id": id, "title": "title", "status": "active", "acquired": map[string]any{"day": 1, "time": "08:09"}, "resolved": nil, "subobjectives": children}
	}
	child := func(id string) any { return entry(id, nil) }
	parent := func(id string, children ...any) any { return entry(id, append([]any{}, children...)) }
	digest := func(objectives ...any) *j.Value {
		raw, err := json.Marshal(objectives)
		if err != nil {
			t.Fatal(err)
		}
		return mustDigest(t, paritytest.Build(t, readVectors(t).Bases["digest"], []paritytest.Change{paritytest.Set("/objectives", string(raw))}))
	}
	first, second := "TASK.A", "TASK.A"+separator+"TASK.B"
	unchanged := parent(second, child("TASK.C"))
	diff, _, err := Compare(digest(parent(first), unchanged), digest(parent(first, child("TASK.B"+separator+"TASK.C")), unchanged), nil)
	if err != nil {
		t.Fatal(err)
	}
	added := diff.Get("objectives").Get("added").Items
	if len(added) != 1 || added[0].Get("parentId").Str != first || added[0].Get("id").Str != "TASK.B"+separator+"TASK.C" {
		t.Errorf("added = %d entries, expected the new subobjective of the first parent", len(added))
	}
}

func TestStatusIsCaseSensitive(t *testing.T) {
	// The PowerShell core matched statuses without regard to case; the design's status vocabulary is exact.
	base := readVectors(t).Bases["digest"]
	if _, err := ReadDigest(paritytest.Build(t, base, []paritytest.Change{paritytest.Set("/objectives/0/status", `"Active"`)})); !errors.Is(err, j.ErrInvalid) {
		t.Errorf("err = %v", err)
	}
}

func TestDuplicateNamesAreRefused(t *testing.T) {
	base := readVectors(t).Bases["digest"]
	escaped := string(rune(92)) + "u0078"
	for _, extra := range []string{`{"x":1,"x":2}`, `{"x":1,"` + escaped + `":2}`} {
		if _, err := ReadDigest(paritytest.Build(t, base, []paritytest.Change{paritytest.Set("/extra", extra)})); !errors.Is(err, j.ErrInvalid) {
			t.Errorf("%s: err = %v", extra, err)
		}
	}
}

func TestSemanticsRefuseADiffOfAnotherPair(t *testing.T) {
	base := readVectors(t).Bases["digest"]
	baseline := mustDigest(t, base)
	target := mustDigest(t, paritytest.Build(t, base, []paritytest.Change{paritytest.Set("/generatedAt", `"2026-08-10T12:01:00.0000000Z"`)}))
	reset, _, err := Compare(nil, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := RequireSemantics(reset, baseline, target, nil); !errors.Is(err, ErrSemantics) {
		t.Errorf("err = %v, expected %v", err, ErrSemantics)
	}
}

func TestMoneyDeltaKeepsAtMostTwoDecimalsForCents(t *testing.T) {
	base := readVectors(t).Bases["digest"]
	withMoney := func(cents int64) *j.Value {
		raw := `{"amount":` + MoneyAmount(cents, 100).String() + `,"minorUnits":` + strconv.FormatInt(cents, 10) + `,"minorUnitsPerUnit":100,"currency":"real"}`
		return mustDigest(t, paritytest.Build(t, base, []paritytest.Change{paritytest.Set("/character/money", raw)}))
	}
	for index := range int64(3000) {
		before, after := index*104729%2000001-1000000, index*130363%2000001-1000000
		diff, _, err := Compare(withMoney(before), withMoney(after), nil)
		if err != nil {
			t.Fatal(err)
		}
		delta := diff.Get("character").Get("moneyDelta")
		value, ok := j.ParseDecimal(delta)
		if !ok || !value.Equal(MoneyAmount(after-before, 100)) {
			t.Fatalf("%d to %d: delta %s", before, after, delta.Raw)
		}
		if _, fraction, _ := strings.Cut(string(delta.Raw), "."); len(fraction) > 2 {
			t.Fatalf("%d to %d: delta %s has more than two decimals", before, after, delta.Raw)
		}
	}
}
