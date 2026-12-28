package semantics

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"testing"

	"companion-core/digests"
	"companion-core/paritytest"
)

// currentChecks holds one check of each status. The vectors were recorded for adapter version 3, whose digest only counted
// the checks.
const currentChecks = `{"seenOnly":1,"failed":1,"retryable":1,"unspecified":1,"listed":{"a":{"skill":"Logic","status":"seenOnly","owner":null},` +
	`"b":{"skill":"Half Light","status":"failed","owner":"A Person"},"c":{"skill":"Logic","status":"retryable","owner":"A Door"},` +
	`"d":{"skill":"Logic","status":"unspecified","owner":null}}}`

func current(t *testing.T, recorded []byte) []byte {
	t.Helper()
	return paritytest.Build(t, recorded, []paritytest.Change{
		paritytest.Set("/adapterVersion", strconv.Itoa(AdapterVersion)), paritytest.Set("/extra/whiteChecks", currentChecks)})
}

// TestVerdictsMatchThePowerShellValidator replays the verdicts that the retired PowerShell validator gave for synthetic
// digests that the core admits.
func TestVerdictsMatchThePowerShellValidator(t *testing.T) {
	var vectors struct {
		Base  json.RawMessage
		Cases []struct {
			Changes []paritytest.Change
			Verdict string
		}
	}
	paritytest.Read(t, "vectors.json", &vectors)
	if len(vectors.Cases) == 0 {
		t.Fatal("the vectors are empty")
	}
	vectors.Base = current(t, vectors.Base)
	for _, item := range vectors.Cases {
		digest, err := digests.ReadDigest(paritytest.Build(t, vectors.Base, item.Changes))
		if err != nil {
			t.Fatalf("%s: %v", paritytest.Describe(item.Changes), err)
		}
		// The PowerShell validator broke down on a thought list that is not an array. The digest breaks a rule there, so
		// this validator rejects it.
		// The PowerShell validator accepted any count of checks. A changed count now disagrees with the listed checks.
		changesCount := slices.ContainsFunc(item.Changes, func(change paritytest.Change) bool { return strings.HasPrefix(change.Path, "/extra/whiteChecks/") })
		if expected := item.Verdict == "accepted" && !changesCount; Valid(digest) != expected {
			t.Errorf("%s: valid = %v, recorded verdict %s", paritytest.Describe(item.Changes), !expected, item.Verdict)
		}
	}
}

func TestCountsMustAgreeWithTheListedChecks(t *testing.T) {
	var vectors struct{ Base json.RawMessage }
	paritytest.Read(t, "vectors.json", &vectors)
	base := current(t, vectors.Base)
	for _, item := range []struct {
		path, raw string
		valid     bool
	}{
		{"/extra/whiteChecks", currentChecks, true},
		{"/extra/whiteChecks", `{"seenOnly":0,"failed":0,"retryable":0,"unspecified":0,"listed":{}}`, true},
		{"/extra/whiteChecks/seenOnly", "2", false},
		{"/extra/whiteChecks/failed", "0", false},
		{"/extra/whiteChecks/retryable", "2", false},
		{"/extra/whiteChecks/unspecified", "0", false},
		{"/extra/whiteChecks/listed/a/status", `"failed"`, false},
		{"/extra/whiteChecks/listed/a/status", `"passed"`, false},
		{"/extra/whiteChecks/listed/a/skill", `"LOGIC"`, false},
		{"/extra/whiteChecks/listed/a/owner", "1", false},
		{"/extra/whiteChecks/listed/a/condition", `"text"`, false},
		{"/extra/whiteChecks/listed", "[]", false},
		{"/extra/whiteChecks/other", "0", false},
	} {
		digest, err := digests.ReadDigest(paritytest.Build(t, base, []paritytest.Change{paritytest.Set(item.path, item.raw)}))
		if err != nil {
			t.Fatal(err)
		}
		if actual := Valid(digest); actual != item.valid {
			t.Errorf("%s = %s: valid = %v", item.path, item.raw, actual)
		}
	}
}
