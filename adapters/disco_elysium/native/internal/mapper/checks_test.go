package mapper

import (
	"bytes"
	"testing"

	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/paritytest"
)

// check is an entry of the save's check lists with the parts that the digest leaves out.
func check(id, skill, actor, more string) string {
	return `{"FlagName":"` + id + `","SkillType":"` + skill + `","Actor":` + actor + `,"difficulty":12,` +
		`"checkPrecondition":"hidden condition","CheckModifiers":[{"explanation":"hidden modifier"}]` + more + `}`
}

func named(name string) string {
	return `{"id":7,"fields":[{"title":"Description","value":"hidden description"},{"title":"Name","value":"` + name + `"}]}`
}

// mapChecks maps a dump that holds the given lists.
func mapChecks(t *testing.T, seen, failed, reopened string) (string, []byte) {
	t.Helper()
	all := readVectors(t)
	holder := `{"SeenWhiteCheckCache":` + seen + `,"WhiteCheckCache":` + failed + `,"ReopenedWhiteChecksByActorName":` + reopened + `}`
	return runDigest(t, paritytest.Build(t, all.Base, []paritytest.Change{paritytest.Set(checksInDumpPath, holder)}), all.Options)
}

func TestTheDigestListsEachCheckWithItsStatusAndCountsThem(t *testing.T) {
	seen := `{"seen.two":` + check("seen.two", "LOGIC", "null", `,"isOnlySeen":true`) +
		`,"seen.one":` + check("seen.one", "EMPATHY", named("A Door"), `,"isOnlySeen":true`) +
		`,"unmarked.one":` + check("unmarked.one", "LOGIC", named("A Door"), `,"isOnlySeen":false`) +
		`,"unmarked.two":` + check("unmarked.two", "DRAMA", "null", "") + `}`
	failed := `{"failed.one":` + check("failed.one", "DRAMA", named("A Person"), "") + `}`
	reopened := `{"A Person":{"open.one":[` + check("open.one", "LOGIC", named("A Person"), "") + `],"open.two":[` + check("open.two", "DRAMA", named("A Person"), "") + `]},"Nobody":{"open.three":[]}}`
	reason, digest := mapChecks(t, seen, failed, reopened)
	if digest == nil {
		t.Fatal(reason)
	}
	root, err := j.Parse(digest, j.Digest)
	if err != nil {
		t.Fatal(err)
	}
	const expected = `{"seenOnly":2,"failed":1,"retryable":2,"unspecified":2,"listed":{` +
		`"failed.one":{"skill":"Drama","status":"failed","owner":"A Person"},` +
		`"open.one":{"skill":"Logic","status":"retryable","owner":"A Person"},` +
		`"open.two":{"skill":"Drama","status":"retryable","owner":"A Person"},` +
		`"seen.one":{"skill":"Empathy","status":"seenOnly","owner":"A Door"},` +
		`"seen.two":{"skill":"Logic","status":"seenOnly","owner":null},` +
		`"unmarked.one":{"skill":"Logic","status":"unspecified","owner":"A Door"},` +
		`"unmarked.two":{"skill":"Drama","status":"unspecified","owner":null}}}`
	if actual := string(j.Compact(root.Get("extra").Get("whiteChecks"))); actual != expected {
		t.Errorf("whiteChecks = %s, expected %s", actual, expected)
	}
	if bytes.Contains(digest, []byte("hidden")) {
		t.Errorf("the digest holds a condition, a modifier text or a description: %s", digest)
	}
}

func TestANewCheckAndAChangedStatusAreSeparateChangesInTheDiff(t *testing.T) {
	digest := func(seen, failed, reopened string) *j.Value {
		reason, data := mapChecks(t, seen, failed, reopened)
		if data == nil {
			t.Fatal(reason)
		}
		result, err := digests.ReadDigest(data)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	baseline := digest("{}", `{"one":`+check("one", "LOGIC", "null", "")+`}`, "{}")
	target := digest(`{"two":`+check("two", "DRAMA", named("A Door"), `,"isOnlySeen":true`)+`}`, "{}", `{"A Person":{"one":[`+check("one", "LOGIC", "null", "")+`]}}`)
	diff, _, err := digests.Compare(baseline, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	const expected = `[{"path":"/extra/whiteChecks/failed","fromPresent":true,"toPresent":true,"from":1,"to":0},` +
		`{"path":"/extra/whiteChecks/listed/one/status","fromPresent":true,"toPresent":true,"from":"failed","to":"retryable"},` +
		`{"path":"/extra/whiteChecks/listed/two","fromPresent":false,"toPresent":true,"from":null,"to":{"skill":"Drama","status":"seenOnly","owner":"A Door"}},` +
		`{"path":"/extra/whiteChecks/retryable","fromPresent":true,"toPresent":true,"from":0,"to":1},` +
		`{"path":"/extra/whiteChecks/seenOnly","fromPresent":true,"toPresent":true,"from":0,"to":1}]`
	if actual := string(j.Compact(diff.Get("extraChanges"))); actual != expected {
		t.Errorf("extraChanges = %s, expected %s", actual, expected)
	}
}

func TestACheckInTwoListsGetsTheStatusThatLetsThePlayerDoMore(t *testing.T) {
	entry := check("one", "LOGIC", "null", `,"isOnlySeen":true`)
	unmarked := check("one", "LOGIC", "null", "")
	for _, item := range []struct{ seen, failed, reopened, status string }{
		{entry, `{"one":` + entry + `}`, `{}`, "failed"},
		{entry, `{"one":` + entry + `}`, `{"A Person":{"one":[` + entry + `]}}`, "retryable"},
		{unmarked, `{"one":` + entry + `}`, `{}`, "failed"},
		{unmarked, `{}`, `{"A Person":{"one":[` + entry + `]}}`, "retryable"},
	} {
		reason, digest := mapChecks(t, `{"one":`+item.seen+`}`, item.failed, item.reopened)
		if !bytes.Contains(digest, []byte(`"listed":{"one":{"skill":"Logic","status":"`+item.status+`","owner":null}}`)) {
			t.Errorf("reason = %q, digest = %s, expected status %s", reason, digest, item.status)
		}
	}
}

func TestMappingRefusesCheckListsOfAnotherShape(t *testing.T) {
	all := readVectors(t)
	entry := check("one", "LOGIC", "null", "")
	for _, item := range []struct {
		path   string
		raw    *string
		reason string
	}{
		{checksInDumpPath, nil, "dump seen white-check cache is missing"},
		{checksInDumpPath + "/SeenWhiteCheckCache", nil, "dump seen white-check cache is missing"},
		{checksInDumpPath + "/SeenWhiteCheckCache", raw(`{"one":1}`), "dump seen white-check entry has wrong kind"},
		{checksInDumpPath + "/SeenWhiteCheckCache", raw(`{"one":{"isOnlySeen":"true"}}`), "dump seen white-check Boolean has wrong kind"},
		{checksInDumpPath + "/WhiteCheckCache", raw(`[]`), "dump failed white-check cache is missing"},
		{checksInDumpPath + "/WhiteCheckCache", raw(`{"one":null}`), "dump failed white-check entry has wrong kind"},
		{checksInDumpPath + "/WhiteCheckCache", raw(`{"one":{"SkillType":"LOGIC"}}`), "white-check source has no id or skill"},
		{checksInDumpPath + "/WhiteCheckCache", raw(`{"one":{"FlagName":"one"}}`), "white-check source has no id or skill"},
		{checksInDumpPath + "/WhiteCheckCache", raw(`{"one":{"FlagName":"one","SkillType":"UNKNOWN"}}`), "white-check skill has no unique vendor entry: UNKNOWN"},
		{checksInDumpPath + "/ReopenedWhiteChecksByActorName", nil, "dump reopened white-check lists are missing"},
		{checksInDumpPath + "/ReopenedWhiteChecksByActorName", raw(`{"A Person":[` + entry + `]}`), "dump reopened white-check owner has wrong kind"},
		{checksInDumpPath + "/ReopenedWhiteChecksByActorName", raw(`{"A Person":{"one":` + entry + `}}`), "dump reopened white-check list has wrong kind"},
		{checksInDumpPath + "/ReopenedWhiteChecksByActorName", raw(`{"A Person":{"one":[1]}}`), "dump reopened white-check entry has wrong kind"},
	} {
		changes := []paritytest.Change{{Path: item.path, Raw: item.raw}}
		if reason, _ := runDigest(t, paritytest.Build(t, all.Base, changes), all.Options); reason != item.reason {
			t.Errorf("%s: reason = %q, expected %q", paritytest.Describe(changes), reason, item.reason)
		}
	}
}

func raw(text string) *string { return &text }
