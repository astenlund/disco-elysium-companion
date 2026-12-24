// Package digests holds the rules of the digest and diff documents that every adapter shares: their validation, the
// comparison of two digests and the test for an uneventful diff. It knows nothing about any game.
package digests

import (
	"fmt"
	"strings"

	j "companion-core/jsondoc"
)

// SchemaVersion is the digest and diff schema that this core reads and writes.
const SchemaVersion = 2

var (
	digestFields    = []string{"schemaVersion", "adapterVersion", "game", "generatedAt", "source", "session", "character", "objectives", "inventory", "extra"}
	objectiveFields = []string{"id", "title", "status", "acquired", "resolved", "subobjectives"}
	statuses        = []string{"active", "done", "failed", "locked"}
	diffFields      = []string{"schemaVersion", "adapterVersion", "game", "hasChanges", "hasUnrepresentedChanges", "baselineGeneratedAt", "currentGeneratedAt", "currentSource", "sessionChange", "objectives", "character", "inventory", "extraChanges"}
	buckets         = []struct {
		name   string
		status []string
	}{{"added", []string{"status"}}, {"removed", []string{"lastStatus"}}, {"statusChanged", []string{"from", "to"}}}
)

// ErrOtherSchema marks a digest whose schema version is not the one that this core supports.
var ErrOtherSchema = fmt.Errorf("%w: another schema version", j.ErrInvalid)

// ReadDigest admits a digest document. The error of a document with another schema version is ErrOtherSchema.
func ReadDigest(data []byte) (*j.Value, error) {
	root, err := j.Parse(data, j.Digest)
	if err != nil {
		return nil, err
	}
	if version, err := j.AnyInteger(root.Get("schemaVersion")); err == nil && version != SchemaVersion {
		return nil, ErrOtherSchema
	}
	c := &checker{}
	c.Fields(root, digestFields...)
	c.header(root)
	c.Utc(c.Property(root, "generatedAt"))
	CheckSource(&c.Checker, c.Property(root, "source"))
	c.session(c.Property(root, "session"))
	c.character(c.Property(root, "character"))
	c.objectives(c.Property(root, "objectives"))
	c.inventory(c.Property(root, "inventory"))
	c.Kind(c.Property(root, "extra"), j.Object)
	if c.Failed() {
		return nil, c.Err()
	}
	return root, nil
}

// CheckSourceIdentity requires the three fields that identify a save.
func CheckSourceIdentity(c *j.Checker, v *j.Value) {
	c.Fields(v, "domainId", "saveFile", "savedAt")
	checkIdentityValues(c, v)
}

// CheckSource requires a complete source: the identity, the length and the content digest.
func CheckSource(c *j.Checker, v *j.Value) {
	c.Fields(v, "domainId", "saveFile", "savedAt", "byteLength", "contentSha256")
	checkIdentityValues(c, v)
	c.Integer(c.Property(v, "byteLength"), 1, maximumInteger)
	c.Hex(c.Property(v, "contentSha256"), 64)
}

func checkIdentityValues(c *j.Checker, v *j.Value) {
	c.Hex(c.Property(v, "domainId"), 64)
	c.Require(!strings.ContainsAny(c.Text(c.Property(v, "saveFile")), `/\`))
	c.Utc(c.Property(v, "savedAt"))
}

const maximumInteger = 1<<63 - 1

type checker struct{ j.Checker }

func (c *checker) header(root *j.Value) {
	c.Require(c.AnyInteger(c.Property(root, "schemaVersion")) == SchemaVersion)
	c.AnyInteger(c.Property(root, "adapterVersion"))
	c.Text(c.Property(root, "game"))
}

func (c *checker) session(v *j.Value) {
	c.Fields(v, "day", "time", "location", "playtimeNote")
	c.dayTimeValues(v)
	c.Text(c.Property(v, "location"))
	note := c.Property(v, "playtimeNote")
	c.Require(note.Kind == j.Null || note.Kind == j.String)
}

func (c *checker) dayTime(v *j.Value) {
	c.Fields(v, "day", "time")
	c.dayTimeValues(v)
}

func (c *checker) dayTimeValues(v *j.Value) {
	c.AnyInteger(c.Property(v, "day"))
	c.Require(isClock(c.Text(c.Property(v, "time"))))
}

func isClock(text string) bool {
	if len(text) != 5 || text[2] != ':' {
		return false
	}
	for _, index := range []int{0, 1, 3, 4} {
		if text[index] < '0' || text[index] > '9' {
			return false
		}
	}
	return text[:2] <= "23" && text[3] <= '5'
}

func (c *checker) character(v *j.Value) {
	c.Fields(v, "level", "xp", "unspentPoints", "money", "vitals", "skills")
	for _, name := range []string{"level", "xp", "unspentPoints"} {
		c.Integer(c.Property(v, name), 0, maximumInteger)
	}
	c.money(c.Property(v, "money"))
	names := uniqueNames{}
	for _, item := range c.Kind(c.Property(v, "vitals"), j.Array).Items {
		c.Fields(item, "name", "value")
		c.unique(names, c.Property(item, "name"))
		c.AnyInteger(c.Property(item, "value"))
	}
	names = uniqueNames{}
	for _, item := range c.Kind(c.Property(v, "skills"), j.Array).Items {
		c.Fields(item, "name", "value", "group")
		c.unique(names, c.Property(item, "name"))
		c.AnyInteger(c.Property(item, "value"))
		c.Text(c.Property(item, "group"))
	}
}

func (c *checker) money(v *j.Value) {
	c.Fields(v, "amount", "minorUnits", "minorUnitsPerUnit", "currency")
	amount := c.Decimal(c.Property(v, "amount"))
	minor := c.AnyInteger(c.Property(v, "minorUnits"))
	perUnit := c.Integer(c.Property(v, "minorUnitsPerUnit"), 1, maximumInteger)
	c.Text(c.Property(v, "currency"))
	c.Require(!c.Failed() && amount.Equal(MoneyAmount(minor, perUnit)))
}

func (c *checker) objectives(v *j.Value) {
	ids := uniqueNames{}
	for _, item := range c.Kind(v, j.Array).Items {
		c.objective(item)
		c.unique(ids, c.Property(item, "id"))
		children := uniqueNames{}
		for _, child := range c.Kind(c.Property(item, "subobjectives"), j.Array).Items {
			c.objective(child)
			c.unique(children, c.Property(child, "id"))
			c.Kind(c.Property(child, "subobjectives"), j.Null)
		}
	}
}

func (c *checker) objective(v *j.Value) {
	c.Fields(v, objectiveFields...)
	c.Text(c.Property(v, "id"))
	c.Kind(c.Property(v, "title"), j.String)
	c.Choice(c.Property(v, "status"), statuses...)
	c.dayTime(c.Property(v, "acquired"))
	if resolved := c.Property(v, "resolved"); resolved.Kind != j.Null {
		c.dayTime(resolved)
	}
}

func (c *checker) inventory(v *j.Value) {
	c.Fields(v, "owned", "equipped", "highlights")
	owned := c.uniqueStrings(c.Property(v, "owned"))
	for _, name := range []string{"equipped", "highlights"} {
		for item := range c.uniqueStrings(c.Property(v, name)) {
			c.Require(owned[item])
		}
	}
}

type uniqueNames map[string]bool

func (c *checker) unique(names uniqueNames, v *j.Value) {
	name := c.Text(v)
	c.Require(!names[name])
	names[name] = true
}

func (c *checker) uniqueStrings(v *j.Value) uniqueNames {
	names := uniqueNames{}
	for _, item := range c.Kind(v, j.Array).Items {
		c.unique(names, item)
	}
	return names
}

// ReadDiff admits a diff document.
func ReadDiff(data []byte) (*j.Value, error) {
	root, err := j.Parse(data, j.Diff)
	if err != nil {
		return nil, err
	}
	c := &checker{}
	c.Fields(root, diffFields...)
	c.header(root)
	hasChanges := c.Boolean(c.Property(root, "hasChanges"))
	unrepresented := c.Boolean(c.Property(root, "hasUnrepresentedChanges"))
	baseline := c.Property(root, "baselineGeneratedAt")
	if baseline.Kind != j.Null {
		c.Utc(baseline)
	}
	c.Utc(c.Property(root, "currentGeneratedAt"))
	CheckSource(&c.Checker, c.Property(root, "currentSource"))
	c.sessionChange(c.Property(root, "sessionChange"))
	c.objectiveChanges(c.Property(root, "objectives"))
	c.characterChange(c.Property(root, "character"))
	c.inventoryChange(c.Property(root, "inventory"))
	c.extraChanges(c.Property(root, "extraChanges"))
	if c.Failed() {
		return nil, c.Err()
	}
	changed := root.Get("sessionChange").Kind != j.Null || hasProgress(root) || len(root.Get("extraChanges").Items) != 0
	c.Require(changed == hasChanges && (baseline.Kind != j.Null || !changed && !unrepresented))
	if c.Failed() {
		return nil, c.Err()
	}
	return root, nil
}

// hasProgress reports a change outside the session and the extra members in an admitted diff.
func hasProgress(root *j.Value) bool {
	character, inventory, objectives := root.Get("character"), root.Get("inventory"), root.Get("objectives")
	for _, name := range []string{"levelDelta", "xpDelta", "moneyDelta"} {
		if delta, _ := j.ParseDecimal(character.Get(name)); !delta.IsZero() {
			return true
		}
	}
	for _, bucket := range buckets {
		if len(objectives.Get(bucket.name).Items) != 0 {
			return true
		}
	}
	return len(character.Get("skillChanges").Items) != 0 || len(inventory.Get("gained").Items) != 0 || len(inventory.Get("lost").Items) != 0 ||
		inventory.Get("equippedChanged").Kind == j.True
}

func (c *checker) sessionChange(v *j.Value) {
	if v.Kind == j.Null {
		return
	}
	c.Fields(v, "from", "to", "locationChanged")
	from, to := c.Property(v, "from"), c.Property(v, "to")
	c.dayTime(from)
	c.dayTime(to)
	c.Require(c.Boolean(c.Property(v, "locationChanged")) || !j.DeepEquals(from, to))
}

func (c *checker) objectiveChanges(v *j.Value) {
	c.Fields(v, "added", "removed", "statusChanged")
	seen := uniqueNames{}
	for _, bucket := range buckets {
		ordered := &ascending{checker: c}
		for _, item := range c.Kind(c.Property(v, bucket.name), j.Array).Items {
			c.Fields(item, append([]string{"id", "parentId"}, bucket.status...)...)
			id := c.Text(c.Property(item, "id"))
			var parent *string
			if value := c.Property(item, "parentId"); value.Kind != j.Null {
				text := c.Text(value)
				parent = &text
			}
			for _, name := range bucket.status {
				c.Choice(c.Property(item, name), statuses...)
			}
			if bucket.name == "statusChanged" {
				c.Require(c.Text(c.Property(item, "from")) != c.Text(c.Property(item, "to")))
			}
			key := objectiveKey(parent, id)
			c.Require(!seen[key])
			seen[key] = true
			ordered.next(key)
		}
	}
}

// objectiveKey is the composite key that identifies and orders a diff's objective entries. The prefix keeps an entry
// without a parent apart from every parent id and sorts it first. Two NUL characters end the parent, and a NUL inside the
// parent is escaped, so that no two pairs share a key and the keys sort by parent and then by id.
func objectiveKey(parent *string, id string) string {
	if parent == nil {
		return "\x00\x00" + id
	}
	return "\x01" + strings.ReplaceAll(*parent, "\x00", "\x00\x01") + "\x00\x00" + id
}

// ascending requires strictly increasing ordinal keys, which also makes them unique.
type ascending struct {
	*checker
	previous string
	started  bool
}

func (a *ascending) next(key string) {
	a.Require(!a.started || j.CompareOrdinal(a.previous, key) < 0)
	a.previous, a.started = key, true
}

func (c *checker) characterChange(v *j.Value) {
	c.Fields(v, "levelDelta", "xpDelta", "moneyDelta", "skillChanges")
	c.AnyInteger(c.Property(v, "levelDelta"))
	c.AnyInteger(c.Property(v, "xpDelta"))
	c.Decimal(c.Property(v, "moneyDelta"))
	names := &ascending{checker: c}
	for _, item := range c.Kind(c.Property(v, "skillChanges"), j.Array).Items {
		c.Fields(item, "name", "from", "to")
		names.next(c.Text(c.Property(item, "name")))
		from, to := c.Property(item, "from"), c.Property(item, "to")
		for _, side := range []*j.Value{from, to} {
			if side.Kind != j.Null {
				c.AnyInteger(side)
			}
		}
		c.Require(!j.DeepEquals(from, to))
	}
}

func (c *checker) inventoryChange(v *j.Value) {
	c.Fields(v, "gained", "lost", "equippedChanged")
	c.Boolean(c.Property(v, "equippedChanged"))
	seen := uniqueNames{}
	for _, name := range []string{"gained", "lost"} {
		ordered := &ascending{checker: c}
		for _, item := range c.Kind(c.Property(v, name), j.Array).Items {
			c.unique(seen, item)
			ordered.next(item.Str)
		}
	}
}

func (c *checker) extraChanges(v *j.Value) {
	paths := &ascending{checker: c}
	for _, item := range c.Kind(v, j.Array).Items {
		c.Fields(item, "path", "fromPresent", "toPresent", "from", "to")
		path := c.Text(c.Property(item, "path"))
		c.Require(IsExtraPointer(path))
		paths.next(path)
		fromPresent, toPresent := c.Boolean(c.Property(item, "fromPresent")), c.Boolean(c.Property(item, "toPresent"))
		from, to := c.Property(item, "from"), c.Property(item, "to")
		c.Require(fromPresent || toPresent)
		c.Require(fromPresent || from.Kind == j.Null)
		c.Require(toPresent || to.Kind == j.Null)
		c.Require(!fromPresent || !toPresent || !j.DeepEquals(from, to))
	}
}

// IsExtraPointer reports a JSON pointer to a member below /extra whose escapes are well formed.
func IsExtraPointer(path string) bool {
	if !strings.HasPrefix(path, "/extra/") {
		return false
	}
	for index := range len(path) {
		if path[index] == '~' && (index+1 == len(path) || path[index+1] != '0' && path[index+1] != '1') {
			return false
		}
	}
	return true
}
