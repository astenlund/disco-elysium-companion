// Package semantics holds the rules that a Disco Elysium digest satisfies beyond the core's own digest rules.
package semantics

import (
	"strings"

	j "companion-core/jsondoc"
)

const (
	// SchemaVersion is the digest schema that this adapter writes. It is a literal of its own and not the core's
	// constant, so that the core notices when the two differ.
	SchemaVersion = 2
	// AdapterVersion is the version of the digest's meaning that these rules describe.
	AdapterVersion = 4
	// Game identifies the game in the digest.
	Game = "disco_elysium"
	// Currency and MinorUnitsPerUnit describe the game's money.
	Currency          = "real"
	MinorUnitsPerUnit = 100

	taskPrefix = "TASK."
)

// The statuses of a listed white check. The player has only seen the check, has failed it and cannot try it yet, or can
// try it again after a failure. The last status means that the save lists the check and does not say which of these holds.
const (
	CheckSeen        = "seenOnly"
	CheckFailed      = "failed"
	CheckRetryable   = "retryable"
	CheckUnspecified = "unspecified"
)

// CheckStatuses names every status. The digest has a count of the same name for each.
var CheckStatuses = []string{CheckSeen, CheckFailed, CheckRetryable, CheckUnspecified}

var skillGroups = map[string]string{
	"Logic": "Intellect", "Encyclopedia": "Intellect", "Rhetoric": "Intellect", "Drama": "Intellect", "Conceptualization": "Intellect", "Visual Calculus": "Intellect",
	"Volition": "Psyche", "Inland Empire": "Psyche", "Empathy": "Psyche", "Authority": "Psyche", "Suggestion": "Psyche", "Esprit de Corps": "Psyche",
	"Endurance": "Fysique", "Pain Threshold": "Fysique", "Physical Instrument": "Fysique", "Shivers": "Fysique", "Electrochemistry": "Fysique", "Half Light": "Fysique",
	"Hand/Eye Coordination": "Motorics", "Perception": "Motorics", "Reaction Speed": "Motorics", "Savoir Faire": "Motorics", "Interfacing": "Motorics", "Composure": "Motorics",
}

// IsTaskID reports whether id names a journal task.
func IsTaskID(id string) bool { return strings.HasPrefix(id, taskPrefix) && len(id) > len(taskPrefix) }

// Title derives the display title of a journal task from its id.
func Title(id string) string {
	return strings.ReplaceAll(strings.TrimPrefix(id, taskPrefix), "_", " ")
}

// Valid reports whether a digest that satisfies the core's rules also satisfies the adapter's.
func Valid(digest *j.Value) bool {
	c := &j.Checker{}
	c.Require(c.AnyInteger(c.Property(digest, "schemaVersion")) == SchemaVersion)
	c.Require(c.AnyInteger(c.Property(digest, "adapterVersion")) == AdapterVersion)
	c.Choice(c.Property(digest, "game"), Game)
	c.Kind(c.Property(c.Property(digest, "session"), "playtimeNote"), j.Null)
	checkCharacter(c, c.Property(digest, "character"))
	for _, objective := range items(c, c.Property(digest, "objectives")) {
		checkObjective(c, objective)
	}
	checkExtra(c, c.Property(digest, "extra"))
	return !c.Failed()
}

// items returns the items of a required array.
func items(c *j.Checker, v *j.Value) []*j.Value {
	c.Kind(v, j.Array)
	if c.Failed() {
		return nil
	}
	return v.Items
}

func checkCharacter(c *j.Checker, character *j.Value) {
	money := c.Property(character, "money")
	c.Integer(c.Property(money, "minorUnitsPerUnit"), MinorUnitsPerUnit, MinorUnitsPerUnit)
	c.Choice(c.Property(money, "currency"), Currency)
	vitals := items(c, c.Property(character, "vitals"))
	c.Require(len(vitals) == 2)
	if !c.Failed() {
		c.Choice(c.Property(vitals[0], "name"), "health")
		c.Choice(c.Property(vitals[1], "name"), "morale")
	}
	skills := items(c, c.Property(character, "skills"))
	c.Require(len(skills) == len(skillGroups))
	seen := map[string]bool{}
	for _, skill := range skills {
		name := c.Text(c.Property(skill, "name"))
		group, known := skillGroups[name]
		c.Require(known && !seen[name])
		seen[name] = true
		c.Choice(c.Property(skill, "group"), group)
		c.AnyInteger(c.Property(skill, "value"))
	}
}

func checkObjective(c *j.Checker, objective *j.Value) {
	checkTask(c, objective)
	status := c.Choice(c.Property(objective, "status"), "active", "done")
	resolved := c.Property(objective, "resolved")
	c.Require(resolved != nil && (resolved.Kind == j.Null) == (status == "active"))
	for _, child := range items(c, c.Property(objective, "subobjectives")) {
		checkTask(c, child)
		c.Choice(c.Property(child, "status"), status)
		c.Kind(c.Property(child, "resolved"), j.Null)
	}
}

func checkTask(c *j.Checker, task *j.Value) {
	id := c.Text(c.Property(task, "id"))
	title := c.Property(task, "title")
	c.Require(IsTaskID(id) && title != nil && title.Kind == j.String && title.Str == Title(id))
}

func checkExtra(c *j.Checker, extra *j.Value) {
	c.Fields(extra, "party", "reputation", "thoughts", "whiteChecks", "dayPhase")
	checkMembers(c, c.Property(extra, "party"), boolean, "kimInParty", "cunoInParty")
	reputation := c.Property(extra, "reputation")
	c.Fields(reputation, "communist", "moralist", "ultraliberal", "nationalist", "kim", "copStyle")
	for _, name := range []string{"communist", "moralist", "ultraliberal", "nationalist", "kim"} {
		c.AnyInteger(c.Property(reputation, name))
	}
	checkMembers(c, c.Property(reputation, "copStyle"), integer, "sorry", "superstar", "apocalypse", "boring", "art")
	checkThoughts(c, c.Property(extra, "thoughts"))
	checkWhiteChecks(c, c.Property(extra, "whiteChecks"))
	checkMembers(c, c.Property(extra, "dayPhase"), boolean, "hasSlept", "canSleep")
}

// checkMembers requires an object with exactly the named members, each of which passes check.
func checkMembers(c *j.Checker, v *j.Value, check func(*j.Checker, *j.Value), names ...string) {
	c.Fields(v, names...)
	for _, name := range names {
		check(c, c.Property(v, name))
	}
}

func boolean(c *j.Checker, v *j.Value) { c.Boolean(v) }
func integer(c *j.Checker, v *j.Value) { c.AnyInteger(v) }

// checkWhiteChecks requires counts that agree with the statuses of the listed checks.
func checkWhiteChecks(c *j.Checker, checks *j.Value) {
	c.Fields(checks, append([]string{"listed"}, CheckStatuses...)...)
	listed := c.Kind(c.Property(checks, "listed"), j.Object)
	if c.Failed() {
		return
	}
	counts := map[string]int64{}
	for _, check := range listed.Members {
		c.Fields(check.Value, "skill", "status", "owner")
		_, known := skillGroups[c.Text(c.Property(check.Value, "skill"))]
		c.Require(check.Name != "" && known)
		counts[c.Choice(c.Property(check.Value, "status"), CheckStatuses...)]++
		if owner := c.Property(check.Value, "owner"); owner != nil && owner.Kind != j.Null {
			c.Text(owner)
		}
	}
	for _, status := range CheckStatuses {
		c.Integer(c.Property(checks, status), counts[status], counts[status])
	}
}

// checkThoughts requires ascending ids that no other list repeats.
func checkThoughts(c *j.Checker, thoughts *j.Value) {
	lists := []string{"cooking", "fixed", "forgotten", "known"}
	c.Fields(thoughts, lists...)
	seen := map[string]bool{}
	for _, list := range lists {
		previous := ""
		for _, item := range items(c, c.Property(thoughts, list)) {
			id := c.Text(item)
			c.Require(!seen[id] && j.CompareOrdinal(previous, id) < 0)
			seen[id] = true
			previous = id
		}
	}
}
