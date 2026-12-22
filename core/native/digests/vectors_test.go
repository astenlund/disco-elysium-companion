package digests

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	j "companion-core/jsondoc"
)

// change replaces the member or item at a JSON pointer with raw JSON text, or removes it when the text is absent.
type change struct {
	Path string
	Raw  *string
}

// vectors holds the answers that the retired PowerShell core gave for synthetic documents.
type vectors struct {
	Bases     map[string]json.RawMessage
	Documents []struct {
		Base    string
		Changes []change
		Valid   bool
	}
	Comparisons []struct {
		Name              string
		Baseline, Target  []change
		Excluded, Ambient []string
		Error, Diff       *string
		Unused            []string
		Uneventful        bool
	}
}

func readVectors(t *testing.T) vectors {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var result vectors
	if err := json.Unmarshal(data, &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Documents) == 0 || len(result.Comparisons) == 0 {
		t.Fatal("the vectors are empty")
	}
	return result
}

// build applies changes to a base document and returns its bytes.
func build(t *testing.T, base json.RawMessage, changes []change) []byte {
	t.Helper()
	root, err := j.Parse(base, j.Digest)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range changes {
		apply(t, root, strings.Split(item.Path, "/")[1:], item.Raw)
	}
	return j.Compact(root)
}

// apply makes one change. A replacement is held as a number value, whose raw text is written unchanged.
func apply(t *testing.T, node *j.Value, tokens []string, raw *string) {
	t.Helper()
	name := pointerUnescape.Replace(tokens[0])
	index := slices.IndexFunc(node.Members, func(member j.Member) bool { return member.Name == name })
	if node.Kind == j.Array {
		index, _ = strconv.Atoi(name)
	}
	if len(tokens) > 1 {
		if node.Kind == j.Array {
			apply(t, node.Items[index], tokens[1:], raw)
		} else {
			apply(t, node.Members[index].Value, tokens[1:], raw)
		}
		return
	}
	switch {
	case raw == nil && node.Kind == j.Array:
		node.Items = slices.Delete(node.Items, index, index+1)
	case raw == nil:
		node.Members = slices.Delete(node.Members, index, index+1)
	case node.Kind == j.Array:
		node.Items[index] = &j.Value{Kind: j.Number, Raw: []byte(*raw)}
	case index < 0:
		node.Members = append(node.Members, j.Member{Name: name, Value: &j.Value{Kind: j.Number, Raw: []byte(*raw)}})
	default:
		node.Members[index].Value = &j.Value{Kind: j.Number, Raw: []byte(*raw)}
	}
}

func TestDocumentRulesMatchThePowerShellCore(t *testing.T) {
	all := readVectors(t)
	for _, item := range all.Documents {
		data := build(t, all.Bases[item.Base], item.Changes)
		read := ReadDiff
		if item.Base == "digest" {
			read = ReadDigest
		}
		if _, err := read(data); (err == nil) != item.Valid || err != nil && !errors.Is(err, j.ErrInvalid) {
			t.Errorf("%s %s: err = %v, expected valid = %v", item.Base, describe(item.Changes), err, item.Valid)
		}
	}
}

func describe(changes []change) string {
	var parts []string
	for _, item := range changes {
		raw := "removed"
		if item.Raw != nil {
			raw = *item.Raw
		}
		parts = append(parts, item.Path+" = "+raw)
	}
	return strings.Join(parts, ", ")
}

func TestComparisonMatchesThePowerShellCore(t *testing.T) {
	all := readVectors(t)
	for _, item := range all.Comparisons {
		t.Run(item.Name, func(t *testing.T) {
			var baseline *j.Value
			if item.Baseline != nil {
				baseline = mustDigest(t, build(t, all.Bases["digest"], item.Baseline))
			}
			target := mustDigest(t, build(t, all.Bases["digest"], item.Target))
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
			if string(diff.Raw) != *item.Diff {
				t.Errorf("diff\n%s\nexpected\n%s", diff.Raw, *item.Diff)
			}
			// The PowerShell warning list was sorted; the order here is the configuration's.
			if slices.Sort(unused); !slices.Equal(unused, item.Unused) {
				t.Errorf("unused = %v, expected %v", unused, item.Unused)
			}
			if Uneventful(diff, item.Ambient) != item.Uneventful {
				t.Errorf("uneventful = %v", !item.Uneventful)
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
	target := mustDigest(t, build(t, base, []change{{"/inventory/equipped", new(`["hat","coat"]`)}, {"/inventory/highlights", new(`["pen","hat"]`)}}))
	diff, _, err := Compare(baseline, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	if diff.Get("hasChanges").Kind != j.False || diff.Get("hasUnrepresentedChanges").Kind != j.False {
		t.Errorf("reordered sets changed the diff: %s", diff.Raw)
	}
}

func TestStatusIsCaseSensitive(t *testing.T) {
	// The PowerShell core matched statuses without regard to case; the design's status vocabulary is exact.
	base := readVectors(t).Bases["digest"]
	if _, err := ReadDigest(build(t, base, []change{{"/objectives/0/status", new(`"Active"`)}})); !errors.Is(err, j.ErrInvalid) {
		t.Errorf("err = %v", err)
	}
}

func TestDuplicateNamesAreRefused(t *testing.T) {
	base := readVectors(t).Bases["digest"]
	escaped := string(rune(92)) + "u0078"
	for _, extra := range []string{`{"x":1,"x":2}`, `{"x":1,"` + escaped + `":2}`} {
		if _, err := ReadDigest(build(t, base, []change{{"/extra", &extra}})); !errors.Is(err, j.ErrInvalid) {
			t.Errorf("%s: err = %v", extra, err)
		}
	}
}

func TestSemanticsRefuseADiffOfAnotherPair(t *testing.T) {
	base := readVectors(t).Bases["digest"]
	baseline := mustDigest(t, base)
	target := mustDigest(t, build(t, base, []change{{"/generatedAt", new(`"2026-08-10T12:01:00.0000000Z"`)}}))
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
		return mustDigest(t, build(t, base, []change{{"/character/money", &raw}}))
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
