package semantics

import (
	"encoding/json"
	"testing"

	"companion-core/digests"
	"companion-core/paritytest"
)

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
	for _, item := range vectors.Cases {
		digest, err := digests.ReadDigest(paritytest.Build(t, vectors.Base, item.Changes))
		if err != nil {
			t.Fatalf("%s: %v", paritytest.Describe(item.Changes), err)
		}
		// The PowerShell validator broke down on a thought list that is not an array. The digest breaks a rule there, so
		// this validator rejects it.
		if expected := item.Verdict == "accepted"; Valid(digest) != expected {
			t.Errorf("%s: valid = %v, expected %s", paritytest.Describe(item.Changes), !expected, item.Verdict)
		}
	}
}
