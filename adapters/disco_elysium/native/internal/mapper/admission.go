package mapper

import (
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode"

	"companion-core/digests"
	j "companion-core/jsondoc"

	"disco-elysium-adapter/internal/semantics"
)

// taskVariables is the number of TASK. variables that every save of the supported game version holds.
const taskVariables = 1131

const (
	taskPrefix    = "TASK."
	booksVariable = "character.books_read_counter"
	backslash     = 0x5c
)

var (
	stateFieldName = regexp.MustCompile("^[A-Za-z_][A-Za-z0-9_]*$")
	numericKey     = regexp.MustCompile("^n:[0-9a-f]{16}$")
)

// admitDump checks a dump against the complete schema of a variables-only dump, and the parts of the save that the mapper
// reads, before any value is mapped. The checks run in a fixed order, because the first one that fails names the reason.
func admitDump(root *j.Value) error {
	c := &reasons{}
	names := []string{"source", "header", "world", "states", "tlv"}
	c.require(root.Kind == j.Object, "dump root is not an object")
	c.require(j.Fields(root, names...) == nil, "dump root has an invalid field set")
	for _, name := range names {
		c.require(isKind(root.Get(name), j.Object), "dump."+name+" is not an object")
	}
	admitSource(c, root.Get("source"))
	admitVariables(c, root.Get("tlv"))
	world := root.Get("world")
	admitJournal(c, world.Get("aquiredJournalTasks"))
	admitCharacterSheet(c, world.Get("characterSheet"))
	admitCatalog(c, world.Get("inventoryState").Get("itemListState"))
	for _, axis := range reputationAxes {
		value := root.Get("tlv").Get("variables").Get(axis.variable)
		c.require(value == nil || isInteger(value), "reputation source has wrong kind: "+axis.variable)
	}
	admitSeenChecks(c, world.Get("failedWhiteChecksHolder").Get("SeenWhiteCheckCache"))
	admitUnreadParts(c, root)
	return c.err
}

func admitSource(c *reasons, source *j.Value) {
	entries := source.Get("entries")
	hash := source.Get("contentSha256")
	c.require(j.Fields(source, "zipName", "byteLength", "contentSha256", "entries") == nil && isKind(source.Get("zipName"), j.String) &&
		isKind(hash, j.String) && j.IsHex(hash.Str, 64) && isKind(entries, j.Array), "dump source has an invalid field set")
	_, err := j.Integer(source.Get("byteLength"), 1, 1<<63-1)
	c.require(err == nil, "dump source byte length is invalid")
}

// admitUnreadParts checks the parts of the dump that no digest value comes from. A dump tool that breaks them cannot be
// trusted with the others.
func admitUnreadParts(c *reasons, root *j.Value) {
	source := root.Get("source")
	c.require(isText(source.Get("zipName")), "dump source has an empty zip name")
	entries := items(source.Get("entries"))
	c.require(len(entries) > 0, "dump source has no entries")
	for _, entry := range entries {
		c.require(entry.Kind == j.String, "dump source has an invalid entry")
	}
	states := root.Get("states")
	c.require(j.Fields(states, "areaStates", "shownOrbs") == nil, "dump states have an invalid field set")
	for _, namespace := range members(states) {
		c.require(namespace.Value.Kind == j.Object, "dump states have an invalid namespace")
		for _, record := range members(namespace.Value) {
			c.require(isRecordName(record.Name), "dump states have an invalid record name")
			c.require(record.Value.Kind == j.Object && len(record.Value.Members) > 0, "dump states have an invalid record")
			for _, field := range members(record.Value) {
				c.require(stateFieldName.MatchString(field.Name), "dump states have an invalid field name")
				c.require(isBoolean(field.Value) || isInteger(field.Value), "dump states have an invalid value")
			}
		}
	}
	for _, variable := range members(root.Get("tlv").Get("variables")) {
		c.require(isLuaValue(variable.Value), "dump variable store holds an invalid value")
	}
}

// isRecordName reports a name that a line of states.lua can hold between its quotation marks.
func isRecordName(name string) bool {
	return name != "" && !strings.ContainsFunc(name, func(character rune) bool {
		return unicode.IsControl(character) || character == '"' || character == backslash
	})
}

// isLuaValue reports a value in the form that the dump tool gives to a Lua value. A table is always an object, never an
// array, and its keys name their own type.
func isLuaValue(v *j.Value) bool {
	switch v.Kind {
	case j.Array:
		return false
	case j.Number:
		_, err := strconv.ParseFloat(string(v.Raw), 64)
		return err == nil
	}
	for _, member := range v.Members {
		if !isLuaKey(member.Name) || !isLuaValue(member.Value) {
			return false
		}
	}
	return true
}

// isLuaKey reports the form of a string key, a Boolean key, or the bits of a finite number. Negative zero has no key of its
// own, because Lua takes it for zero.
func isLuaKey(key string) bool {
	if !numericKey.MatchString(key) {
		return strings.HasPrefix(key, "s:") || key == "b:0" || key == "b:1"
	}
	bits, err := strconv.ParseUint(strings.TrimPrefix(key, "n:"), 16, 64)
	number := math.Float64frombits(bits)
	return err == nil && !math.IsNaN(number) && !math.IsInf(number, 0) && (number != 0 || bits == 0)
}

func admitVariables(c *reasons, tlv *j.Value) {
	variables := tlv.Get("variables")
	c.require(j.Fields(tlv, "variables") == nil && isKind(variables, j.Object), "dump is not variables-only")
	books := variables.Get(booksVariable)
	c.require(books != nil, "dump variable-store signature is missing books counter")
	c.require(isInteger(books), "dump variable-store books counter is not an integer")
	count := 0
	for _, variable := range members(variables) {
		if strings.HasPrefix(variable.Name, taskPrefix) {
			c.require(isBoolean(variable.Value), "dump variable-store task signature is invalid")
			count++
		}
	}
	c.require(count == taskVariables, "dump variable-store task signature count is invalid")
}

func admitJournal(c *reasons, journal *j.Value) {
	c.require(isKind(journal, j.Object), "dump journal is missing")
	acquisitions, resolutions, subtasks := journal.Get("TaskAquisitions"), journal.Get("TaskResolutions"), journal.Get("SubtaskAquisitions")
	c.require(isKind(acquisitions, j.Object) && isKind(resolutions, j.Object) && isKind(subtasks, j.Object), "dump journal has invalid containers")
	for _, task := range members(acquisitions) {
		c.require(semantics.IsTaskID(task.Name) && task.Value.Kind == j.Object, "dump journal acquisitions are invalid")
	}
	sameTasks := len(members(acquisitions)) == len(members(resolutions))
	for _, task := range members(resolutions) {
		c.require(semantics.IsTaskID(task.Name) && (task.Value.Kind == j.Object || task.Value.Kind == j.Null), "dump journal resolutions are invalid")
		sameTasks = sameTasks && acquisitions.Get(task.Name) != nil
	}
	c.require(sameTasks, "dump journal acquisition and resolution keys differ")
	for _, parent := range members(subtasks) {
		c.require(acquisitions.Get(parent.Name) != nil && parent.Value.Kind == j.Object, "dump journal subtask parent is invalid")
		for _, child := range members(parent.Value) {
			c.require(semantics.IsTaskID(child.Name) && child.Value.Kind == j.Object, "dump journal subtask is invalid")
		}
	}
}

func admitCharacterSheet(c *reasons, sheet *j.Value) {
	c.require(isKind(sheet, j.Object), "dump character sheet is missing")
	sets := map[string]map[string]bool{}
	for _, name := range []string{"gainedItems", "equippedItems", "gainedThoughts", "cookingThoughts", "fixedThoughts", "forgottenThoughts"} {
		list := sheet.Get(name)
		c.require(isKind(list, j.Array), "dump character-sheet array is invalid: "+name)
		set := map[string]bool{}
		for _, item := range items(list) {
			c.require(isText(item) && !set[item.Str], "dump character-sheet array has invalid values: "+name)
			set[item.Str] = true
		}
		sets[name] = set
	}
	c.requireEach(sheet.Get("equippedItems"), func(id string) bool { return sets["gainedItems"][id] }, "equipped item is not owned")
	c.requireEach(sheet.Get("cookingThoughts"), func(id string) bool { return sets["gainedThoughts"][id] }, "cooking thought lifecycle is invalid")
	c.requireEach(sheet.Get("fixedThoughts"), func(id string) bool { return sets["gainedThoughts"][id] && !sets["cookingThoughts"][id] }, "fixed thought lifecycle is invalid")
	c.requireEach(sheet.Get("forgottenThoughts"), func(id string) bool { return !sets["gainedThoughts"][id] }, "forgotten thought lifecycle is invalid")
}

func admitCatalog(c *reasons, catalog *j.Value) {
	c.require(isKind(catalog, j.Array), "dump item catalog is missing")
	seen := map[string]bool{}
	for _, item := range items(catalog) {
		name := item.Get("itemName")
		c.require(isText(name) && !seen[name.Str], "dump item catalog has invalid item names")
		if name != nil {
			seen[name.Str] = true
		}
		fresh := item.Get("isFresh")
		c.require(fresh == nil || isBoolean(fresh), "dump item catalog freshness has wrong kind")
	}
}

func admitSeenChecks(c *reasons, seen *j.Value) {
	c.require(isKind(seen, j.Object), "dump seen white-check cache is missing")
	for _, check := range members(seen) {
		c.require(check.Value.Kind == j.Object, "dump seen white-check entry has wrong kind")
		onlySeen := check.Value.Get("isOnlySeen")
		c.require(onlySeen == nil || isBoolean(onlySeen), "dump seen white-check Boolean has wrong kind")
	}
}

// reasons keeps the first failure of a sequence of checks.
type reasons struct{ err error }

// failure is a reason that the mapper reports.
type failure string

func (f failure) Error() string { return string(f) }

func (r *reasons) require(condition bool, reason string) {
	if r.err == nil && !condition {
		r.err = failure(reason)
	}
}

func (r *reasons) requireEach(list *j.Value, condition func(id string) bool, reason string) {
	for _, item := range items(list) {
		r.require(condition(item.Str), reason)
	}
}

func isKind(v *j.Value, kind j.Kind) bool { return v != nil && v.Kind == kind }
func isText(v *j.Value) bool              { return isKind(v, j.String) && v.Str != "" }
func isBoolean(v *j.Value) bool           { return isKind(v, j.True) || isKind(v, j.False) }

func isInteger(v *j.Value) bool {
	_, err := j.AnyInteger(v)
	return err == nil
}

func items(v *j.Value) []*j.Value {
	if v == nil {
		return nil
	}
	return v.Items
}

func members(v *j.Value) []j.Member {
	if v == nil {
		return nil
	}
	return v.Members
}

// admitDigest applies the core's rules and the adapter's to a finished digest.
func admitDigest(data []byte) error {
	digest, err := digests.ReadDigest(data)
	if err != nil {
		return err
	}
	return j.Require(semantics.Valid(digest))
}
