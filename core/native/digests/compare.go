package digests

import (
	"errors"
	"math/big"
	"slices"
	"strings"

	j "companion-core/jsondoc"
)

var (
	// ErrIncompatible marks two digests whose money units differ, so no diff between them has a meaning.
	ErrIncompatible = errors.New("digest money units are incompatible")
	// ErrSemantics marks a diff that its own digest pair does not produce.
	ErrSemantics = errors.New("diff does not match its digest pair")
)

// MoneyAmount is the amount that a digest states for a number of minor units.
func MoneyAmount(minorUnits, perUnit int64) j.Decimal {
	return j.DecimalQuotient(big.NewInt(minorUnits), perUnit)
}

// Compare builds the diff from baseline to target. Without a baseline the diff is empty. It returns the excluded paths
// that neither digest contains, in the order of the configuration, so the caller can warn about them.
func Compare(baseline, target *j.Value, excludedPaths []string) (diff *j.Value, unusedPaths []string, err error) {
	if baseline == nil {
		diff, err = emptyDiff(target)
		return diff, nil, err
	}
	leftMoney, rightMoney := baseline.Get("character").Get("money"), target.Get("character").Get("money")
	for _, name := range []string{"currency", "minorUnitsPerUnit"} {
		if !j.DeepEquals(leftMoney.Get(name), rightMoney.Get(name)) {
			return nil, nil, ErrIncompatible
		}
	}
	excluded := map[string]bool{}
	for _, path := range excludedPaths {
		if resolves(baseline, target, path) {
			excluded[path] = true
		} else {
			unusedPaths = append(unusedPaths, path)
		}
	}
	extra := &extraWalk{excluded: excluded}
	extra.visit(baseline.Get("extra"), target.Get("extra"), "/extra")
	session := sessionChange(baseline.Get("session"), target.Get("session"))
	objectives := objectiveChanges(baseline.Get("objectives"), target.Get("objectives"))
	character := characterChange(baseline.Get("character"), target.Get("character"))
	inventory := inventoryChange(baseline.Get("inventory"), target.Get("inventory"))
	extraChanges := extra.bytes()
	hasChanges := session != nil || objectives.changed || character.changed || inventory.changed || len(extra.changes) != 0

	out := diffHeader(target, hasChanges)
	out.String("baselineGeneratedAt", baseline.Get("generatedAt").Str)
	diffTarget(out, target)
	if session == nil {
		out.Null("sessionChange")
	} else {
		out.Raw("sessionChange", session)
	}
	out.Raw("objectives", objectives.raw).Raw("character", character.raw).Raw("inventory", inventory.raw).Raw("extraChanges", extraChanges)
	out.Bool("hasUnrepresentedChanges", extra.excludedChanged || hasUnrepresentedChange(baseline, target))
	diff, err = ReadDiff(out.Bytes())
	return diff, unusedPaths, err
}

// RequireSemantics requires that comparing the digest pair again gives the diff.
func RequireSemantics(diff, baseline, target *j.Value, excludedPaths []string) error {
	expected, _, err := Compare(baseline, target, excludedPaths)
	if err != nil {
		return err
	}
	if !j.DeepEquals(diff, expected) {
		return ErrSemantics
	}
	return nil
}

// Uneventful reports a diff without progress. The clock, the day, the place and the ambient extra paths can change without any.
func Uneventful(diff *j.Value, ambientPaths []string) bool {
	if diff.Get("hasChanges").Kind == j.False {
		return true
	}
	if hasProgress(diff) {
		return false
	}
	for _, change := range diff.Get("extraChanges").Items {
		path := change.Get("path").Str
		if !slices.ContainsFunc(ambientPaths, func(ambient string) bool { return path == ambient || strings.HasPrefix(path, ambient+"/") }) {
			return false
		}
	}
	return true
}

func diffHeader(target *j.Value, hasChanges bool) *j.ObjectWriter {
	return j.NewObject().Int("schemaVersion", SchemaVersion).Int("adapterVersion", integer(target, "adapterVersion")).String("game", target.Get("game").Str).
		Bool("hasChanges", hasChanges)
}

func diffTarget(out *j.ObjectWriter, target *j.Value) {
	out.String("currentGeneratedAt", target.Get("generatedAt").Str).Raw("currentSource", j.Compact(target.Get("source")))
}

func emptyDiff(target *j.Value) (*j.Value, error) {
	out := diffHeader(target, false).Bool("hasUnrepresentedChanges", false).Null("baselineGeneratedAt")
	diffTarget(out, target)
	out.Null("sessionChange")
	out.Raw("objectives", []byte(`{"added":[],"removed":[],"statusChanged":[]}`))
	out.Raw("character", []byte(`{"levelDelta":0,"xpDelta":0,"moneyDelta":0,"skillChanges":[]}`))
	out.Raw("inventory", []byte(`{"gained":[],"lost":[],"equippedChanged":false}`))
	out.Raw("extraChanges", []byte(`[]`))
	return ReadDiff(out.Bytes())
}

// integer reads an integer member of an admitted document.
func integer(v *j.Value, name string) int64 {
	number, _ := j.AnyInteger(v.Get(name))
	return number
}

func sessionChange(left, right *j.Value) []byte {
	moved := left.Get("location").Str != right.Get("location").Str
	if !moved && integer(left, "day") == integer(right, "day") && left.Get("time").Str == right.Get("time").Str {
		return nil
	}
	stamp := func(v *j.Value) []byte {
		return j.NewObject().Int("day", integer(v, "day")).String("time", v.Get("time").Str).Bytes()
	}
	return j.NewObject().Raw("from", stamp(left)).Raw("to", stamp(right)).Bool("locationChanged", moved).Bytes()
}

// part is one member of a diff and whether it holds a change.
type part struct {
	raw     []byte
	changed bool
}

type objectiveEntry struct {
	parent *string
	value  *j.Value
}

func objectiveEntries(objectives *j.Value) map[string]objectiveEntry {
	entries := map[string]objectiveEntry{}
	for _, objective := range objectives.Items {
		id := objective.Get("id").Str
		entries[objectiveKey(nil, id)] = objectiveEntry{value: objective}
		for _, child := range objective.Get("subobjectives").Items {
			entries[objectiveKey(&id, child.Get("id").Str)] = objectiveEntry{parent: &id, value: child}
		}
	}
	return entries
}

func objectiveChanges(left, right *j.Value) part {
	before, after := objectiveEntries(left), objectiveEntries(right)
	added, removed, changed := j.NewArray(), j.NewArray(), j.NewArray()
	count := 0
	for _, key := range sortedUnion(before, after) {
		old, wasPresent := before[key]
		current, isPresent := after[key]
		switch {
		case !wasPresent:
			added.Raw(j.NewObject().String("id", current.value.Get("id").Str).String("status", current.value.Get("status").Str).NullableString("parentId", current.parent).Bytes())
		case !isPresent:
			removed.Raw(j.NewObject().String("id", old.value.Get("id").Str).String("lastStatus", old.value.Get("status").Str).NullableString("parentId", old.parent).Bytes())
		case old.value.Get("status").Str != current.value.Get("status").Str:
			changed.Raw(j.NewObject().String("id", current.value.Get("id").Str).String("from", old.value.Get("status").Str).String("to", current.value.Get("status").Str).
				NullableString("parentId", current.parent).Bytes())
		default:
			continue
		}
		count++
	}
	return part{j.NewObject().Raw("added", added.Bytes()).Raw("removed", removed.Bytes()).Raw("statusChanged", changed.Bytes()).Bytes(), count != 0}
}

func sortedUnion[V any](left, right map[string]V) []string {
	keys := make([]string, 0, len(left)+len(right))
	for key := range left {
		keys = append(keys, key)
	}
	for key := range right {
		if _, exists := left[key]; !exists {
			keys = append(keys, key)
		}
	}
	j.SortOrdinal(keys)
	return keys
}

func byName(items *j.Value) map[string]*j.Value {
	entries := make(map[string]*j.Value, len(items.Items))
	for _, item := range items.Items {
		entries[item.Get("name").Str] = item
	}
	return entries
}

func characterChange(left, right *j.Value) part {
	level := integer(right, "level") - integer(left, "level")
	xp := integer(right, "xp") - integer(left, "xp")
	leftMoney, rightMoney := left.Get("money"), right.Get("money")
	minorUnits := new(big.Int).Sub(big.NewInt(integer(rightMoney, "minorUnits")), big.NewInt(integer(leftMoney, "minorUnits")))
	money := j.DecimalQuotient(minorUnits, integer(rightMoney, "minorUnitsPerUnit"))
	before, after := byName(left.Get("skills")), byName(right.Get("skills"))
	skills, count := j.NewArray(), 0
	for _, name := range sortedUnion(before, after) {
		from, to := before[name].Get("value"), after[name].Get("value")
		if j.DeepEquals(from, to) {
			continue
		}
		count++
		skills.Raw(j.NewObject().String("name", name).Raw("from", integerOrNull(from)).Raw("to", integerOrNull(to)).Bytes())
	}
	raw := j.NewObject().Int("levelDelta", level).Int("xpDelta", xp).Raw("moneyDelta", []byte(money.String())).Raw("skillChanges", skills.Bytes()).Bytes()
	return part{raw, level != 0 || xp != 0 || !money.IsZero() || count != 0}
}

func integerOrNull(v *j.Value) []byte {
	if v == nil {
		return []byte("null")
	}
	return v.Raw
}

func stringSet(items *j.Value) map[string]bool {
	set := make(map[string]bool, len(items.Items))
	for _, item := range items.Items {
		set[item.Str] = true
	}
	return set
}

// missingFrom returns the strings of one set that another lacks, in ordinal order.
func missingFrom(set, other map[string]bool) []string {
	var missing []string
	for item := range set {
		if !other[item] {
			missing = append(missing, item)
		}
	}
	j.SortOrdinal(missing)
	return missing
}

func sameSet(left, right *j.Value) bool {
	return len(left.Items) == len(right.Items) && len(missingFrom(stringSet(left), stringSet(right))) == 0
}

func inventoryChange(left, right *j.Value) part {
	before, after := stringSet(left.Get("owned")), stringSet(right.Get("owned"))
	gained, lost := missingFrom(after, before), missingFrom(before, after)
	equipped := !sameSet(left.Get("equipped"), right.Get("equipped"))
	raw := j.NewObject().Raw("gained", stringArray(gained)).Raw("lost", stringArray(lost)).Bool("equippedChanged", equipped).Bytes()
	return part{raw, len(gained) != 0 || len(lost) != 0 || equipped}
}

func stringArray(values []string) []byte {
	out := j.NewArray()
	for _, value := range values {
		out.String(value)
	}
	return out.Bytes()
}

// hasUnrepresentedChange reports a change in a fixed field that a diff does not show.
func hasUnrepresentedChange(left, right *j.Value) bool {
	leftCharacter, rightCharacter := left.Get("character"), right.Get("character")
	return !sameSet(left.Get("inventory").Get("highlights"), right.Get("inventory").Get("highlights")) ||
		!j.DeepEquals(left.Get("session").Get("playtimeNote"), right.Get("session").Get("playtimeNote")) ||
		!j.DeepEquals(leftCharacter.Get("unspentPoints"), rightCharacter.Get("unspentPoints")) ||
		vitalsDiffer(byName(leftCharacter.Get("vitals")), byName(rightCharacter.Get("vitals"))) ||
		skillGroupsDiffer(byName(leftCharacter.Get("skills")), byName(rightCharacter.Get("skills"))) ||
		objectiveDetailsDiffer(objectiveEntries(left.Get("objectives")), objectiveEntries(right.Get("objectives")))
}

// vitalsDiffer reports vitals that only one side has, or whose value differs.
func vitalsDiffer(before, after map[string]*j.Value) bool {
	return slices.ContainsFunc(sortedUnion(before, after), func(name string) bool {
		return !j.DeepEquals(before[name].Get("value"), after[name].Get("value"))
	})
}

// skillGroupsDiffer reports a skill of both sides that moved to another group. A diff already shows a skill that only one
// side has.
func skillGroupsDiffer(before, after map[string]*j.Value) bool {
	for name, old := range before {
		if current, exists := after[name]; exists && !j.DeepEquals(old.Get("group"), current.Get("group")) {
			return true
		}
	}
	return false
}

func objectiveDetailsDiffer(before, after map[string]objectiveEntry) bool {
	for key, old := range before {
		current, exists := after[key]
		if !exists {
			continue
		}
		for _, field := range []string{"title", "acquired", "resolved"} {
			if !j.DeepEquals(old.value.Get(field), current.value.Get(field)) {
				return true
			}
		}
	}
	return false
}
