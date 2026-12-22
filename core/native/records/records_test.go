package records

import (
	"strings"
	"testing"

	j "companion-core/jsondoc"
	"companion-core/paritytest"
)

const (
	source  = `{"domainId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","saveFile":"save.zip","savedAt":"2026-10-07T01:23:45.1234567Z","byteLength":1,"contentSha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}`
	moment  = `"2026-10-07T01:23:45.1234567Z"`
	earlier = `"2026-10-07T01:23:45.1234566Z"`
	later   = `"2026-10-07T01:23:45.1234568Z"`

	// consumed is a record that starts from a reset.
	consumed = `{"stateEventVersion":1,"logicalOutboxId":"cccccccccccccccccccccccccccccccc-7","incarnationId":"cccccccccccccccccccccccccccccccc","sequence":7,` +
		`"kind":"consumed","createdAt":` + moment + `,"principal":"principal","repairOperationId":null,"adapterVersion":1,"game":"game","baseline":null,` +
		`"sourceFloor":{"domainId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","saveFile":"save.zip","savedAt":` + moment + `},` +
		`"refresh":{"attempted":true,"commitObserved":true,"attempts":1},"warnings":[],"baselineReset":true,` +
		`"diff":{"schemaVersion":2,"adapterVersion":1,"game":"game","currentGeneratedAt":` + moment + `,"currentSource":` + source + `,"baselineGeneratedAt":null,` +
		`"hasChanges":false,"hasUnrepresentedChanges":false,"sessionChange":null,"objectives":{"added":[],"removed":[],"statusChanged":[]},` +
		`"character":{"levelDelta":0,"xpDelta":0,"moneyDelta":0,"skillChanges":[]},"inventory":{"gained":[],"lost":[],"equippedChanged":false},"extraChanges":[]},` +
		`"state":{"schemaVersion":2,"adapterVersion":1,"game":"game","generatedAt":` + moment + `,"source":` + source + `}}`
)

var set = paritytest.Set

// Each kind is the consumed record with these changes.
var (
	fromBaseline = []paritytest.Change{set("/baseline", `{"generatedAt":`+earlier+`,"source":`+source+`}`), set("/baselineReset", "false"), set("/diff/baselineGeneratedAt", earlier)}
	snapshot     = []paritytest.Change{set("/kind", `"snapshot"`), set("/baseline", `{"generatedAt":`+moment+`,"source":`+source+`}`), set("/baselineReset", "false"), set("/diff/baselineGeneratedAt", moment)}
	resync       = []paritytest.Change{set("/kind", `"resync"`), set("/repairOperationId", `"repair"`)}
)

func validate(t *testing.T, sequence int64, lists ...[]paritytest.Change) error {
	t.Helper()
	document := []byte(consumed)
	for _, changes := range lists {
		document = paritytest.Build(t, document, changes)
	}
	root, err := j.Parse(document, j.StateEvent)
	if err != nil {
		return err
	}
	return Validate(root, sequence)
}

func TestEveryKindHasAValidForm(t *testing.T) {
	for name, changes := range map[string][]paritytest.Change{"reset": nil, "change": fromBaseline, "snapshot": snapshot, "resync": resync} {
		for _, sequence := range []int64{0, 7} {
			if err := validate(t, sequence, changes); err != nil {
				t.Errorf("%s with the expected sequence %d: %v", name, sequence, err)
			}
		}
	}
}

func TestOneWrongMemberRefusesARecord(t *testing.T) {
	zeros, digest := `"`+strings.Repeat("0", 64)+`"`, strings.Repeat("c", 32)
	emptiness := []paritytest.Change{
		set("/diff/hasChanges", "true"), set("/diff/hasUnrepresentedChanges", "true"), set("/diff/sessionChange", "{}"),
		set("/diff/objectives/added", "[1]"), set("/diff/objectives/removed", "[1]"), set("/diff/objectives/statusChanged", "[1]"),
		set("/diff/character/levelDelta", "1"), set("/diff/character/xpDelta", "1"), set("/diff/character/moneyDelta", "0.01"), set("/diff/character/skillChanges", "[1]"),
		set("/diff/inventory/gained", "[1]"), set("/diff/inventory/lost", "[1]"), set("/diff/inventory/equippedChanged", "true"), set("/diff/extraChanges", "[1]"),
		{Path: "/diff/inventory"}, {Path: "/diff/character"}, {Path: "/diff/objectives"},
	}
	for name, test := range map[string]struct{ base, wrong []paritytest.Change }{
		"every kind": {nil, []paritytest.Change{
			set("/other", "1"), {Path: "/principal"}, set("/stateEventVersion", "2"),
			set("/logicalOutboxId", `"`+digest+`-8"`), set("/logicalOutboxId", `"`+digest+`-07"`), set("/incarnationId", `"`+strings.Repeat("d", 32)+`"`), set("/incarnationId", `"`+strings.ToUpper(digest)+`"`),
			set("/sequence", "8"), set("/sequence", "0"), set("/sequence", "7.5"), set("/sequence", "9007199254740992"),
			set("/kind", `"Consumed"`), set("/kind", "null"), set("/createdAt", `"2026-10-07T01:23:45Z"`), set("/principal", `""`), set("/principal", `"two words\n"`), set("/principal", `"next\u0085line"`), set("/principal", `"last\u009f"`),
			set("/repairOperationId", `"repair"`), set("/adapterVersion", "2"), set("/adapterVersion", `"1"`), set("/game", `"other"`), set("/game", `""`),
			set("/baseline", "1"), set("/sourceFloor/savedAt", later), set("/sourceFloor/saveFile", `"tave.zip"`), set("/sourceFloor/domainId", zeros), set("/sourceFloor", "null"),
			set("/refresh/attempted", "false"), set("/refresh/attempts", "0"), set("/refresh/attempts", "4"), set("/refresh/commitObserved", "1"), set("/refresh", "{}"),
			set("/warnings", "null"), set("/warnings", `[{"code":"consume-cache-fallback","detail":null}]`),
			set("/baselineReset", "false"), set("/diff/baselineGeneratedAt", moment),
			set("/diff/currentSource/byteLength", "2"), set("/diff/currentGeneratedAt", later), set("/diff/schemaVersion", "3"), set("/diff/adapterVersion", "2"), set("/diff/game", `"other"`),
			set("/state/generatedAt", later), set("/state/adapterVersion", "2"), set("/state/game", `"other"`), set("/state/source/byteLength", "0"), set("/state/source/contentSha256", `"x"`), set("/state", "null"), set("/diff", "[]"),
		}},
		"a change": {fromBaseline, []paritytest.Change{
			set("/baselineReset", "true"), set("/diff/baselineGeneratedAt", "null"), set("/diff/baselineGeneratedAt", later), set("/baseline/generatedAt", `"x"`), set("/baseline/source", "null"), set("/baseline/other", "1"),
		}},
		// A change must lead to another digest, and a snapshot must not.
		"a change to the same digest":   {snapshot, []paritytest.Change{set("/kind", `"consumed"`)}},
		"a snapshot of another digest":  {fromBaseline, []paritytest.Change{set("/kind", `"snapshot"`)}},
		"a snapshot from a reset":       {nil, []paritytest.Change{set("/kind", `"snapshot"`)}},
		"a snapshot with a change":      {snapshot, emptiness},
		"a resync with a change":        {resync, emptiness},
		"a resync without an operation": {resync, []paritytest.Change{set("/repairOperationId", "null"), set("/repairOperationId", `""`)}},
		"a resync from a baseline":      {fromBaseline, []paritytest.Change{set("/kind", `"resync"`)}},
	} {
		t.Run(name, func(t *testing.T) {
			for _, wrong := range test.wrong {
				changes := []paritytest.Change{wrong}
				if name == "a resync from a baseline" {
					changes = append(changes, set("/repairOperationId", `"repair"`))
				}
				if validate(t, 0, test.base, changes) == nil {
					t.Errorf("%s was accepted", paritytest.Describe(changes))
				}
			}
		})
	}
	if validate(t, 8) == nil {
		t.Error("a record under the name of another sequence was accepted")
	}
}

func TestReadChecksTheDigestAndTheDiffToo(t *testing.T) {
	// The parts that Validate leaves alone are incomplete in these records.
	if _, err := Read([]byte(consumed), 7); err == nil {
		t.Error("a record with an incomplete digest was accepted")
	}
	if _, err := Read([]byte("\ufeff"+consumed), 7); err == nil {
		t.Error("a record with a byte order mark was accepted")
	}
}

func TestATargetIsNamedByItsTimeAndItsSource(t *testing.T) {
	root, err := j.Parse([]byte(consumed), j.StateEvent)
	if err != nil {
		t.Fatal(err)
	}
	digest := root.Get("state")
	hash, err := TargetHash(digest)
	if err != nil || len(hash) != 64 {
		t.Fatalf("the hash is %q, %v", hash, err)
	}
	for _, change := range []paritytest.Change{set("/state/generatedAt", later), set("/state/source/byteLength", "2"), set("/state/source/saveFile", `"other.zip"`)} {
		other, err := j.Parse(paritytest.Build(t, []byte(consumed), []paritytest.Change{change}), j.StateEvent)
		if err != nil {
			t.Fatal(err)
		}
		if again, err := TargetHash(other.Get("state")); err != nil || again == hash || SameTarget(digest, other.Get("state")) {
			t.Errorf("%s names the same digest", paritytest.Describe([]paritytest.Change{change}))
		}
	}
	for _, change := range []paritytest.Change{{Path: "/state/source"}, set("/state/generatedAt", "1"), set("/state/source/savedAt", "null"), set("/state/source/byteLength", "0")} {
		broken, err := j.Parse(paritytest.Build(t, []byte(consumed), []paritytest.Change{change}), j.StateEvent)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := TargetHash(broken.Get("state")); err == nil {
			t.Errorf("%s has a hash", paritytest.Describe([]paritytest.Change{change}))
		}
	}
}
