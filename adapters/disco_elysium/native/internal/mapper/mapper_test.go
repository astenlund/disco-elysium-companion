package mapper

import (
	"bytes"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	j "companion-core/jsondoc"
	"companion-core/paritytest"

	"disco-elysium-adapter/internal/semantics"
)

// vectors holds the answers that the retired PowerShell mapper gave for synthetic dumps.
type vectors struct {
	Base    jsonText
	Options map[string]string
	Cases   []struct {
		Changes []paritytest.Change
		Options map[string]string
		Reason  string
		Digest  *int
	}
	Digests []string
}

type jsonText []byte

func (v *jsonText) UnmarshalJSON(data []byte) error {
	*v = bytes.Clone(data)
	return nil
}

var generatedAt = regexp.MustCompile(`"generatedAt":"([^"]+)"`)

const referenceDirectory = "../../../game_data"

// The vectors were recorded for adapter version 3, whose digest only counted the white checks. checksInDump and
// checksInDigest replace their white checks, and checks_test.go covers the mapping of checks.
const (
	recordedVersion  = "3"
	checksInDump     = `{"SeenWhiteCheckCache":{"one":{"FlagName":"one","SkillType":"LOGIC","isOnlySeen":true}},"WhiteCheckCache":{},"ReopenedWhiteChecksByActorName":{}}`
	checksInDigest   = `"whiteChecks":{"seenOnly":1,"failed":0,"retryable":0,"unspecified":0,"listed":{"one":{"skill":"Logic","status":"seenOnly","owner":null}}}`
	checksInDumpPath = "/world/failedWhiteChecksHolder"
)

var (
	currentVersion = strconv.Itoa(semantics.AdapterVersion)
	// The PowerShell mapper did not fix the order of the two counts.
	recordedChecks = regexp.MustCompile(`"whiteChecks":[{][^}]*[}]`)
)

// readVectors adds the parts that the vectors leave out to the base dump, which are the TASK. variables and the states, and
// brings the vectors to the current adapter version.
func readVectors(t *testing.T) vectors {
	t.Helper()
	var result vectors
	paritytest.Read(t, "vectors.json", &result)
	var tasks strings.Builder
	for index := range taskVariables {
		fmt.Fprintf(&tasks, `,"TASK.fixture_%d":false`, index+1)
	}
	const last = `"auto.daychange_has_slept":true`
	result.Base = bytes.Replace(result.Base, []byte(last), []byte(last+tasks.String()), 1)
	result.Base = bytes.Replace(result.Base, []byte(`"states":{}`), []byte(`"states":{"areaStates":{"fixture":{"LocationState":-1,"emptied":true}},"shownOrbs":{}}`), 1)
	result.Base = paritytest.Build(t, result.Base, []paritytest.Change{paritytest.Set(checksInDumpPath, checksInDump)})
	result.Options["AdapterVersion"] = currentVersion
	for index, digest := range result.Digests {
		digest = strings.Replace(digest, `"adapterVersion":`+recordedVersion, `"adapterVersion":`+currentVersion, 1)
		result.Digests[index] = recordedChecks.ReplaceAllLiteralString(digest, checksInDigest)
	}
	return result
}

func runDigest(t *testing.T, dump []byte, given ...map[string]string) (reason string, digest []byte) {
	t.Helper()
	directory := t.TempDir()
	dumpPath, outPath := filepath.Join(directory, "dump.json"), filepath.Join(directory, "digest.json")
	if err := os.WriteFile(dumpPath, dump, 0o600); err != nil {
		t.Fatal(err)
	}
	merged := map[string]string{"DumpPath": dumpPath, "OutPath": outPath}
	for _, options := range given {
		maps.Copy(merged, options)
	}
	var arguments []string
	for name, value := range merged {
		arguments = append(arguments, "-"+name, value)
	}
	var stderr bytes.Buffer
	code := Run(arguments, referenceDirectory, &stderr)
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	if code != 0 {
		if len(entries) != 1 {
			t.Errorf("a failed mapping left %v", entries)
		}
		return strings.TrimSuffix(strings.TrimPrefix(stderr.String(), "builddigest: "), "\n"), nil
	}
	digest, err = os.ReadFile(outPath)
	if err != nil || stderr.Len() != 0 || len(entries) != 2 {
		t.Fatalf("err = %v, stderr = %q, files = %v", err, stderr.String(), entries)
	}
	return "", digest
}

// sorted writes a document with the members of every object in ordinal order.
func sorted(t *testing.T, data []byte) string {
	t.Helper()
	root, err := j.Parse(data, j.Digest)
	if err != nil {
		t.Fatal(err)
	}
	var visit func(v *j.Value)
	visit = func(v *j.Value) {
		slices.SortFunc(v.Members, func(left, right j.Member) int { return j.CompareOrdinal(left.Name, right.Name) })
		for _, member := range v.Members {
			visit(member.Value)
		}
		for _, item := range v.Items {
			visit(item)
		}
	}
	visit(root)
	return string(j.Compact(root))
}

// fixedOrders lists the members of the objects whose order the PowerShell mapper fixed.
func fixedOrders(t *testing.T, data []byte) string {
	t.Helper()
	root, err := j.Parse(data, j.Digest)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	extra := root.Get("extra")
	for _, object := range []*j.Value{root, extra, extra.Get("reputation"), extra.Get("reputation").Get("copStyle")} {
		for _, member := range object.Members {
			names = append(names, member.Name)
		}
	}
	return strings.Join(names, ",")
}

// refusedByDesign returns the reason for a dump that the PowerShell mapper accepted or refused later for another reason. The
// PowerShell mapper skipped the parts of the dump schema that no digest value comes from, which the design requires to be
// checked.
func refusedByDesign(changes []paritytest.Change) string {
	if len(changes) != 1 || changes[0].Raw == nil {
		return ""
	}
	raw := *changes[0].Raw
	switch changes[0].Path {
	case "/source/entries":
		if raw == "[]" {
			return "dump source has no entries"
		}
	case "/source/entries/0":
		if !strings.HasPrefix(raw, `"`) {
			return "dump source has an invalid entry"
		}
	case "/states":
		if raw == "{}" {
			return "dump states have an invalid field set"
		}
	case "/tlv/variables/auto.daychange_has_slept":
		if raw == "[]" {
			return "dump variable store holds an invalid value"
		}
	}
	return ""
}

func TestMappingMatchesThePowerShellMapper(t *testing.T) {
	all := readVectors(t)
	if len(all.Cases) == 0 || len(all.Digests) == 0 {
		t.Fatal("the vectors are empty")
	}
	for index, item := range all.Cases {
		if slices.ContainsFunc(item.Changes, func(change paritytest.Change) bool { return strings.HasPrefix(change.Path, checksInDumpPath) }) {
			continue
		}
		// The vectors hold one case with another version than the recorded one, which is now the current version.
		if item.Options["AdapterVersion"] == currentVersion {
			item.Options["AdapterVersion"] = recordedVersion
		}
		t.Run(fmt.Sprint(index), func(t *testing.T) {
			t.Parallel()
			reason, digest := runDigest(t, paritytest.Build(t, all.Base, item.Changes), all.Options, item.Options)
			name := paritytest.Describe(item.Changes) + fmt.Sprint(item.Options)
			if expected := refusedByDesign(item.Changes); expected != "" {
				if reason != expected {
					t.Errorf("%s: reason = %q, expected %q", name, reason, expected)
				}
				return
			}
			if item.Digest == nil {
				if reason != item.Reason {
					t.Errorf("%s: reason = %q, expected %q", name, reason, item.Reason)
				}
				return
			}
			if digest == nil {
				t.Fatalf("%s: reason = %q, expected a digest", name, reason)
			}
			moment := generatedAt.FindSubmatch(digest)
			if moment == nil || !j.IsUtc(string(moment[1])) {
				t.Fatalf("%s: generatedAt is not canonical: %s", name, digest)
			}
			masked := generatedAt.ReplaceAll(digest, []byte(`"generatedAt":"{now}"`))
			expected := []byte(all.Digests[*item.Digest])
			if actual, want := sorted(t, masked), sorted(t, expected); actual != want {
				t.Errorf("%s: digest\n%s\nexpected\n%s", name, actual, want)
			}
			if actual, want := fixedOrders(t, masked), fixedOrders(t, expected); actual != want {
				t.Errorf("%s: member order %s, expected %s", name, actual, want)
			}
		})
	}
}

func TestMappingChecksThePartsThatNoDigestValueComesFrom(t *testing.T) {
	all := readVectors(t)
	for _, item := range []struct{ path, raw, reason string }{
		{"/source/zipName", `""`, "dump source has an empty zip name"},
		{"/source/entries", "[]", "dump source has no entries"},
		{"/states/areaStates", "[]", "dump states have an invalid namespace"},
		{"/states/extra", "{}", "dump states have an invalid field set"},
		{"/states/shownOrbs/orb", "1", "dump states have an invalid record"},
		{"/states/shownOrbs/orb", "{}", "dump states have an invalid record"},
		{"/states/shownOrbs", `{"":{"OrbSeen":1}}`, "dump states have an invalid record name"},
		{"/states/shownOrbs", `{"a\"b":{"OrbSeen":1}}`, "dump states have an invalid record name"},
		{"/states/shownOrbs", `{"` + string(rune(0x85)) + `":{"OrbSeen":1}}`, "dump states have an invalid record name"},
		{"/states/shownOrbs", `{"an orb: 1":{"OrbSeen":1}}`, ""},
		{"/states/shownOrbs/orb", `{"bad-field":1}`, "dump states have an invalid field name"},
		{"/states/shownOrbs/orb", `{"1st":1}`, "dump states have an invalid field name"},
		{"/states/shownOrbs/orb", `{"_Orb1":1}`, ""},
		{"/states/areaStates/fixture/LocationState", "1.5", "dump states have an invalid value"},
		{"/states/areaStates/fixture/LocationState", "null", "dump states have an invalid value"},
		{"/states/areaStates/fixture/LocationState", "false", ""},
		{"/tlv/variables/unread", "[]", "dump variable store holds an invalid value"},
		{"/tlv/variables/unread", `{"s:table":{"n:3ff0000000000000":[]}}`, "dump variable store holds an invalid value"},
		{"/tlv/variables/unread", `{"s:table":{"n:3ff0000000000000":null,"b:0":1.5,"b:1":""}}`, ""},
		{"/tlv/variables/unread", `{"table":1}`, "dump variable store holds an invalid value"},
		{"/tlv/variables/unread", `{"b:2":1}`, "dump variable store holds an invalid value"},
		{"/tlv/variables/unread", `{"n:1":1}`, "dump variable store holds an invalid value"},
		{"/tlv/variables/unread", `{"n:8000000000000000":1}`, "dump variable store holds an invalid value"},
		{"/tlv/variables/unread", `{"n:7ff0000000000000":1}`, "dump variable store holds an invalid value"},
		{"/tlv/variables/unread", "1e400", "dump variable store holds an invalid value"},
	} {
		if reason, _ := runDigest(t, paritytest.Build(t, all.Base, []paritytest.Change{paritytest.Set(item.path, item.raw)}), all.Options); reason != item.reason {
			t.Errorf("%s = %s: reason = %q, expected %q", item.path, item.raw, reason, item.reason)
		}
	}
}

func TestThoughtsThatDifferOnlyInCaseAreDifferentThoughts(t *testing.T) {
	all := readVectors(t)
	var changes []paritytest.Change
	for name, ids := range map[string]string{"gained": `["X","x"]`, "cooking": `["X"]`, "fixed": "[]", "forgotten": "[]"} {
		changes = append(changes, paritytest.Set("/world/characterSheet/"+name+"Thoughts", ids))
	}
	reason, digest := runDigest(t, paritytest.Build(t, all.Base, changes), all.Options)
	if !bytes.Contains(digest, []byte(`"known":["x"]`)) {
		t.Errorf("reason = %q, digest = %s", reason, digest)
	}
}

func TestANewCharacterStartsWithZeros(t *testing.T) {
	all := readVectors(t)
	var changes []paritytest.Change
	for _, name := range []string{"Level", "XpAmount", "SkillPoints"} {
		changes = append(changes, paritytest.Set("/world/playerCharacter/"+name, "0"))
	}
	reason, digest := runDigest(t, paritytest.Build(t, all.Base, changes), all.Options)
	if !bytes.Contains(digest, []byte(`"level":0,"xp":0,"unspentPoints":0`)) {
		t.Errorf("reason = %q, digest = %s", reason, digest)
	}
}

func TestMappingWritesTheSameBytesForTheSameDump(t *testing.T) {
	all := readVectors(t)
	_, first := runDigest(t, all.Base, all.Options)
	_, second := runDigest(t, all.Base, all.Options)
	if mask := []byte("{}"); !bytes.Equal(generatedAt.ReplaceAll(first, mask), generatedAt.ReplaceAll(second, mask)) {
		t.Error("two mappings of one dump differ")
	}
}

func TestMappingResolvesPathsLikeOtherPrograms(t *testing.T) {
	all := readVectors(t)
	reference, err := filepath.Abs(referenceDirectory)
	if err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, "dump.json"), all.Base, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(directory)
	for name, folder := range map[string]string{"relative": "", "forward slashes": filepath.ToSlash(directory) + "/"} {
		out := folder + strings.ReplaceAll(name, " ", "-") + ".json"
		arguments := []string{"-DumpPath", folder + "dump.json", "-OutPath", out}
		for option, value := range all.Options {
			arguments = append(arguments, "-"+option, value)
		}
		var stderr bytes.Buffer
		if code := Run(arguments, reference, &stderr); code != 0 {
			t.Errorf("%s: code = %d, stderr = %q", name, code, stderr.String())
			continue
		}
		if _, err := os.Stat(out); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestMappingRefusesIncompleteOptions(t *testing.T) {
	all := readVectors(t)
	delete(all.Options, "SavedAt")
	if reason, _ := runDigest(t, all.Base, all.Options); reason != "-SavedAt is required" {
		t.Errorf("reason = %q", reason)
	}
}

func TestMappingNeverReplacesAnExistingDigest(t *testing.T) {
	existing := filepath.Join(t.TempDir(), "existing.json")
	if err := os.WriteFile(existing, []byte("kept"), 0o600); err != nil {
		t.Fatal(err)
	}
	all := readVectors(t)
	if reason, _ := runDigest(t, all.Base, all.Options, map[string]string{"OutPath": existing}); reason != "digest destination already exists" {
		t.Errorf("reason = %q", reason)
	}
	if data, err := os.ReadFile(existing); err != nil || string(data) != "kept" {
		t.Errorf("data = %q, err = %v", data, err)
	}
}

func TestReferenceDataMustNameEveryMappedVariable(t *testing.T) {
	parse := func(text string) *j.Value {
		value, err := j.Parse([]byte(text), j.Config)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	row := func(name, initial string) string { return `{"name":"` + name + `","initial_value":` + initial + `}` }
	var rows []string
	for _, axis := range reputationAxes {
		rows = append(rows, row(axis.variable, "0.0"))
	}
	complete := strings.Join(rows, ",")
	for text, expected := range map[string]string{
		complete:                                   "",
		complete + "," + row("other", `"False"`):   "",
		strings.Join(rows[1:], ","):                "reputation mapping names unknown store variable: reputation.communist",
		complete + "," + rows[0]:                   "vendored reputation DB has invalid names",
		strings.Replace(complete, "0.0", "0.5", 1): "reputation mapping names unknown store variable: reputation.communist",
	} {
		_, err := newReference(parse("["+text+"]"), parse(`{"skills":[],"abilities":[]}`))
		if err == nil && expected != "" || err != nil && err.Error() != expected {
			t.Errorf("err = %v, expected %q", err, expected)
		}
	}
	if _, err := readReference(t.TempDir()); err != referenceFailure {
		t.Errorf("err = %v, expected %v", err, referenceFailure)
	}
}

func TestVendoredReputationRowsHoldNoDescriptions(t *testing.T) {
	data, err := os.ReadFile(filepath.Join(referenceDirectory, "variables_reputation.json"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(data, []byte(`"description"`)) {
		t.Error("the vendored reputation rows hold the designers' descriptions, which can contain spoilers")
	}
}
