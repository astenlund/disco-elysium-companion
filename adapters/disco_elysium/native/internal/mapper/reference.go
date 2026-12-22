package mapper

import (
	"math"
	"os"
	"path/filepath"
	"strconv"

	j "companion-core/jsondoc"
)

// axis maps one member of the digest's reputation to the variable that holds it.
type axis struct {
	name     string
	variable string
	copStyle bool
}

var reputationAxes = []axis{
	{name: "communist", variable: "reputation.communist"},
	{name: "moralist", variable: "reputation.moralist"},
	{name: "ultraliberal", variable: "reputation.ultraliberal"},
	{name: "nationalist", variable: "reputation.revacholian_nationhood"},
	{name: "kim", variable: "reputation.kim"},
	{name: "sorry", variable: "reputation.sorry_cop", copStyle: true},
	{name: "superstar", variable: "reputation.superstar_cop", copStyle: true},
	{name: "apocalypse", variable: "reputation.apocalypse_cop", copStyle: true},
	{name: "boring", variable: "reputation.boring_cop", copStyle: true},
	{name: "art", variable: "reputation.art_cop", copStyle: true},
}

// reference is the vendored game data that the mapping needs.
type reference struct {
	initial   map[string]int64
	skills    []*j.Value
	abilities []*j.Value
}

const referenceFailure = failure("vendored DB missing or unparseable")

func readReference(directory string) (reference, error) {
	var documents [2]*j.Value
	for index, name := range []string{"variables_reputation.json", "skill_key_map.json"} {
		data, err := os.ReadFile(filepath.Join(directory, name))
		if err != nil {
			return reference{}, referenceFailure
		}
		if documents[index], err = j.Parse(data, j.Config); err != nil {
			return reference{}, referenceFailure
		}
	}
	return newReference(documents[0], documents[1])
}

// newReference requires a known initial value for every variable that the mapping names, so a misspelled name fails.
func newReference(variables, skillMap *j.Value) (reference, error) {
	c := &reasons{}
	result := reference{initial: map[string]int64{}, skills: items(skillMap.Get("skills")), abilities: items(skillMap.Get("abilities"))}
	seen := map[string]bool{}
	for _, row := range items(variables) {
		name := row.Get("name")
		if !isText(name) || seen[name.Str] {
			return reference{}, failure("vendored reputation DB has invalid names")
		}
		seen[name.Str] = true
		if value, ok := wholeNumber(row.Get("initial_value")); ok {
			result.initial[name.Str] = value
		}
	}
	for _, axis := range reputationAxes {
		_, known := result.initial[axis.variable]
		c.require(known, "reputation mapping names unknown store variable: "+axis.variable)
	}
	return result, c.err
}

// wholeNumber reads a number without a fractional part, which the vendored data writes as 0.0.
func wholeNumber(v *j.Value) (int64, bool) {
	if !isKind(v, j.Number) {
		return 0, false
	}
	if value, err := j.AnyInteger(v); err == nil {
		return value, true
	}
	value, err := strconv.ParseFloat(string(v.Raw), 64)
	if err != nil || math.Trunc(value) != value || math.Abs(value) > j.MaximumSequence {
		return 0, false
	}
	return int64(value), true
}

// displayName returns the display name of the one entry with the given type.
func displayName(entries []*j.Value, kind, description string) (*j.Value, error) {
	var found *j.Value
	count := 0
	for _, entry := range entries {
		if value := entry.Get("skill_type"); isKind(value, j.String) && value.Str == kind {
			found = entry.Get("display_name")
			count++
		}
	}
	if count != 1 || !isText(found) {
		return nil, failure(description + " has no unique vendor entry: " + kind)
	}
	return found, nil
}
