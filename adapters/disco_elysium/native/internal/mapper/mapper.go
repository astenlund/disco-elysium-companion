// Package mapper turns a dump of a Disco Elysium save into a digest.
package mapper

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/nativefs"
	"companion-core/options"

	"disco-elysium-adapter/internal/semantics"
)

var optionNames = []string{"DumpPath", "SourceDomainId", "SourceName", "SavedAt", "SourceLength", "SourceSha256", "AdapterVersion", "OutPath"}

// source describes the save that a dump came from, as the core states it.
type source struct {
	domainID       string
	name           string
	savedAt        string
	length         int64
	sha256         string
	adapterVersion int64
}

// Run executes the digest command and returns its exit code. referenceDirectory holds the vendored game data. A failure
// writes one line with its reason to stderr and publishes nothing.
func Run(arguments []string, referenceDirectory string, stderr io.Writer) int {
	if err := run(arguments, referenceDirectory); err != nil {
		fmt.Fprintf(stderr, "builddigest: %s\n", err)
		return 1
	}
	return 0
}

func run(arguments []string, referenceDirectory string) error {
	given, err := options.Parse(arguments, optionNames, nil)
	if err != nil {
		return err
	}
	if err := given.RequireAll(optionNames...); err != nil {
		return err
	}
	origin, err := readSource(given)
	if err != nil {
		return err
	}
	dump, err := readDump(given.Value("DumpPath"))
	if err != nil {
		return failure("dump JSON is missing or invalid")
	}
	if err := admitDump(dump); err != nil {
		return err
	}
	vendored, err := readReference(referenceDirectory)
	if err != nil {
		return err
	}
	digest, err := build(dump, origin, vendored, time.Now())
	if err != nil {
		return err
	}
	return publish(given.Value("OutPath"), digest)
}

func readSource(given options.Set) (source, error) {
	result := source{domainID: given.Value("SourceDomainId"), name: given.Value("SourceName"), savedAt: given.Value("SavedAt"), sha256: given.Value("SourceSha256")}
	c := &reasons{}
	c.require(j.IsHex(result.domainID, 64) && j.IsHex(result.sha256, 64), "source hash is not lowercase SHA-256 hex")
	c.require(filepath.Base(result.name) == result.name && filepath.VolumeName(result.name) == "" && !strings.ContainsAny(result.name, `/\`), "source name is not a file name")
	var valid bool
	result.length, valid = canonicalInteger(given.Value("SourceLength"))
	c.require(valid && result.length > 0, "invalid SourceLength")
	result.adapterVersion, valid = canonicalInteger(given.Value("AdapterVersion"))
	c.require(valid, "invalid AdapterVersion")
	c.require(j.IsUtc(result.savedAt), "SavedAt is not canonical UTC round-trip format")
	return result, c.err
}

func canonicalInteger(text string) (int64, bool) {
	value, err := strconv.ParseInt(text, 10, 64)
	return value, err == nil && strconv.FormatInt(value, 10) == text
}

func readDump(path string) (*j.Value, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	data, err := nativefs.ReadBounded(path, j.Dump.Bytes)
	if err != nil {
		return nil, err
	}
	return j.Parse(data, j.Dump)
}

func publish(target string, digest []byte) error {
	if _, err := os.Lstat(target); err == nil {
		return failure("digest destination already exists")
	}
	if admitDigest(digest) != nil || nativefs.PublishNew(target, digest) != nil {
		return failure("digest validation or publication failed")
	}
	return nil
}

// build maps an admitted dump. The members of each object have a fixed order, and arrays keep the order of the dump
// unless the digest rules require a sorted one.
func build(dump *j.Value, origin source, vendored reference, now time.Time) ([]byte, error) {
	m := &mapping{dump: dump, world: dump.Get("world"), sheet: dump.Get("world").Get("characterSheet"), variables: dump.Get("tlv").Get("variables"), vendored: vendored}
	length, err := j.AnyInteger(dump.Get("source").Get("byteLength"))
	m.require(err == nil && length == origin.length && dump.Get("source").Get("contentSha256").Str == origin.sha256, "dump source receipt does not match mapper receipt")
	m.requireContainers()

	vitals := j.NewArray().
		Raw(m.vital("health", "endurance")).
		Raw(m.vital("morale", "volition")).Bytes()
	skills := m.skills()
	objectives := m.objectives()
	inventory := m.inventory()
	thoughts := m.thoughts()
	session := m.session()
	character := m.character(vitals, skills)
	extra := m.extra(thoughts)
	if m.err != nil {
		return nil, m.err
	}
	return j.NewObject().
		Int("schemaVersion", semantics.SchemaVersion).
		Int("adapterVersion", origin.adapterVersion).
		String("game", semantics.Game).
		String("generatedAt", now.UTC().Format("2006-01-02T15:04:05.0000000Z")).
		Raw("source", j.NewObject().String("domainId", origin.domainID).String("saveFile", origin.name).String("savedAt", origin.savedAt).
			Int("byteLength", origin.length).String("contentSha256", origin.sha256).Bytes()).
		Raw("session", session).
		Raw("character", character).
		Raw("objectives", objectives).
		Raw("inventory", inventory).
		Raw("extra", extra).Bytes(), nil
}

// mapping reads the mapped values of one dump and keeps the first failure.
type mapping struct {
	reasons
	dump, world, sheet, variables *j.Value
	vendored                      reference
}

func (m *mapping) requireContainers() {
	world, header := m.world, m.dump.Get("header")
	checks, journal := world.Get("failedWhiteChecksHolder"), world.Get("aquiredJournalTasks")
	for _, container := range []struct {
		name  string
		value *j.Value
	}{
		{"world.sunshineClockTimeHolder.time", world.Get("sunshineClockTimeHolder").Get("time")},
		{"world.playerCharacter", world.Get("playerCharacter")},
		{"world.characterSheet", m.sheet},
		{"world.aquiredJournalTasks", journal},
		{"world.inventoryState.itemListState", world.Get("inventoryState").Get("itemListState")},
		{"header.areaId", header.Get("areaId")},
		{"header.partyState", header.Get("partyState")},
		{"world.failedWhiteChecksHolder", checks},
		{"tlv.variables", m.variables},
	} {
		m.require(!isAbsent(container.value), "required source container absent: "+container.name)
	}
	m.require(isKind(checks.Get("WhiteCheckCache"), j.Object), "required source container absent: world.failedWhiteChecksHolder.WhiteCheckCache")
}

func isAbsent(v *j.Value) bool { return v == nil || v.Kind == j.Null }

// field returns a member that must be present. Every mapped value is required unless its own rule states what its
// absence means.
func (m *mapping) field(container *j.Value, name, path string) *j.Value {
	value := container.Get(name)
	m.require(!isAbsent(value), "required source field absent: "+path)
	return value
}

func (m *mapping) integer(container *j.Value, name, path string) int64 {
	value, err := j.AnyInteger(m.field(container, name, path))
	m.require(err == nil, "required source integer has wrong kind: "+path)
	return value
}

func (m *mapping) count(container *j.Value, name, path string) int64 {
	value := m.integer(container, name, path)
	m.require(value >= 0, "required source integer is negative: "+path)
	return value
}

func (m *mapping) boolean(container *j.Value, name, path string) bool {
	value := m.field(container, name, path)
	m.require(isBoolean(value), "required source Boolean has wrong kind: "+path)
	return isKind(value, j.True)
}

// stamp maps a journal time to the day and the clock time.
func (m *mapping) stamp(record *j.Value, path string) []byte {
	day := m.integer(record, "dayCounter", path+".dayCounter")
	return j.NewObject().Int("day", day).String("time", m.clock(record, path)).Bytes()
}

func (m *mapping) clock(record *j.Value, path string) string {
	minutes := m.integer(record, "dayMinutes", path+".dayMinutes")
	m.require(minutes >= 0 && minutes < 24*60, "dayMinutes is outside the clock range")
	return fmt.Sprintf("%02d:%02d", minutes/60, minutes%60)
}

// vital maps the skill that carries a vital's maximum.
func (m *mapping) vital(name, skill string) []byte {
	container := m.field(m.sheet, skill, "world.characterSheet."+skill)
	return j.NewObject().String("name", name).Int("value", m.integer(container, "value", "characterSheet."+skill+".value")).Bytes()
}

// skills maps the children of the character sheet that have a skill type.
func (m *mapping) skills() []byte {
	result := j.NewArray()
	for _, member := range members(m.sheet) {
		kind := member.Value.Get("skillType")
		if kind == nil {
			continue
		}
		ability := member.Value.Get("abilityType")
		m.require(isKind(kind, j.String) && isKind(ability, j.String), "skill source type has wrong kind")
		if m.err != nil {
			return nil
		}
		name, err := displayName(m.vendored.skills, kind.Str, "skill key")
		if err != nil {
			m.err = err
			return nil
		}
		group, err := displayName(m.vendored.abilities, ability.Str, "ability type")
		if err != nil {
			m.err = err
			return nil
		}
		value := m.integer(member.Value, "value", "characterSheet."+kind.Str+".value")
		result.Raw(j.NewObject().String("name", name.Str).Int("value", value).String("group", group.Str).Bytes())
	}
	return result.Bytes()
}

func (m *mapping) objectives() []byte {
	journal := m.world.Get("aquiredJournalTasks")
	result := j.NewArray()
	for _, task := range members(journal.Get("TaskAquisitions")) {
		resolution := journal.Get("TaskResolutions").Get(task.Name)
		status, resolved := "active", []byte("null")
		if !isAbsent(resolution.Get("dayCounter")) {
			status, resolved = "done", m.stamp(resolution, "TaskResolutions."+task.Name)
		}
		children := j.NewArray()
		for _, child := range members(journal.Get("SubtaskAquisitions").Get(task.Name)) {
			acquired := m.stamp(child.Value, "SubtaskAquisitions."+task.Name+"."+child.Name)
			children.Raw(objective(child.Name, status, acquired, []byte("null"), []byte("null")))
		}
		acquired := m.stamp(task.Value, "TaskAquisitions."+task.Name)
		result.Raw(objective(task.Name, status, acquired, resolved, children.Bytes()))
	}
	return result.Bytes()
}

func objective(id, status string, acquired, resolved, children []byte) []byte {
	return j.NewObject().String("id", id).String("title", semantics.Title(id)).String("status", status).
		Raw("acquired", acquired).Raw("resolved", resolved).Raw("subobjectives", children).Bytes()
}

func (m *mapping) inventory() []byte {
	fresh := map[string]bool{}
	for _, item := range items(m.world.Get("inventoryState").Get("itemListState")) {
		fresh[item.Get("itemName").Str] = isKind(item.Get("isFresh"), j.True)
	}
	owned := texts(m.sheet.Get("gainedItems"))
	var highlights []string
	for _, item := range owned {
		if fresh[item] {
			highlights = append(highlights, item)
		}
	}
	return j.NewObject().Raw("owned", list(owned)).Raw("equipped", list(texts(m.sheet.Get("equippedItems")))).Raw("highlights", list(highlights)).Bytes()
}

// thoughts maps the four sorted lists. A thought is known when it was gained and is in no other list.
func (m *mapping) thoughts() []byte {
	result := j.NewObject()
	elsewhere := map[string]bool{}
	for _, name := range []string{"cooking", "fixed", "forgotten"} {
		ids := texts(m.sheet.Get(name + "Thoughts"))
		for _, id := range ids {
			elsewhere[id] = true
		}
		j.SortOrdinal(ids)
		result.Raw(name, list(ids))
	}
	var known []string
	for _, id := range texts(m.sheet.Get("gainedThoughts")) {
		if !elsewhere[id] {
			known = append(known, id)
		}
	}
	j.SortOrdinal(known)
	return result.Raw("known", list(known)).Bytes()
}

func texts(v *j.Value) []string {
	var result []string
	for _, item := range items(v) {
		result = append(result, item.Str)
	}
	return result
}

func list(values []string) []byte {
	result := j.NewArray()
	for _, value := range values {
		result.String(value)
	}
	return result.Bytes()
}

func (m *mapping) session() []byte {
	now := m.world.Get("sunshineClockTimeHolder").Get("time")
	const path = "sunshineClockTimeHolder.time"
	day := m.integer(now, "dayCounter", path+".dayCounter")
	clock := m.clock(now, path)
	location := m.dump.Get("header").Get("areaId")
	if m.err != nil {
		return nil
	}
	return j.NewObject().Int("day", day).String("time", clock).Raw("location", j.Compact(location)).Null("playtimeNote").Bytes()
}

func (m *mapping) character(vitals, skills []byte) []byte {
	player := m.world.Get("playerCharacter")
	const path = "world.playerCharacter."
	balance := m.integer(player, "Money", path+"Money")
	money := j.NewObject().Raw("amount", []byte(digests.MoneyAmount(balance, semantics.MinorUnitsPerUnit).String())).Int("minorUnits", balance).
		Int("minorUnitsPerUnit", semantics.MinorUnitsPerUnit).String("currency", semantics.Currency).Bytes()
	level := m.count(player, "Level", path+"Level")
	xp := m.count(player, "XpAmount", path+"XpAmount")
	points := m.count(player, "SkillPoints", path+"SkillPoints")
	return j.NewObject().Int("level", level).Int("xp", xp).Int("unspentPoints", points).Raw("money", money).Raw("vitals", vitals).Raw("skills", skills).Bytes()
}

func (m *mapping) extra(thoughts []byte) []byte {
	party := m.dump.Get("header").Get("partyState")
	kim := m.boolean(party, "isKimInParty", "partyState.isKimInParty")
	cuno := m.boolean(party, "isCunoInParty", "partyState.isCunoInParty")
	reputation, copStyle := j.NewObject(), j.NewObject()
	for _, axis := range reputationAxes {
		target := reputation
		if axis.copStyle {
			target = copStyle
		}
		target.Int(axis.name, m.reputation(axis.variable))
	}
	checks := m.world.Get("failedWhiteChecksHolder")
	onlySeen := 0
	for _, check := range members(checks.Get("SeenWhiteCheckCache")) {
		if isKind(check.Value.Get("isOnlySeen"), j.True) {
			onlySeen++
		}
	}
	return j.NewObject().
		Raw("party", j.NewObject().Bool("kimInParty", kim).Bool("cunoInParty", cuno).Bytes()).
		Raw("reputation", reputation.Raw("copStyle", copStyle.Bytes()).Bytes()).
		Raw("thoughts", thoughts).
		Raw("whiteChecks", j.NewObject().Int("retryable", int64(len(members(checks.Get("WhiteCheckCache"))))).Int("seenOnly", int64(onlySeen)).Bytes()).
		Raw("dayPhase", j.NewObject().Bool("hasSlept", m.dayPhase("auto.daychange_has_slept")).Bool("canSleep", m.dayPhase("auto.daychange_can_sleep")).Bytes()).Bytes()
}

// reputation reads a variable that a save holds only after the game first changed it.
func (m *mapping) reputation(variable string) int64 {
	if stored := m.variables.Get(variable); stored != nil {
		value, err := j.AnyInteger(stored)
		m.require(err == nil, "reputation source has wrong kind: "+variable)
		return value
	}
	return m.vendored.initial[variable]
}

// dayPhase reads a flag whose value was false in every game that has not stored it.
func (m *mapping) dayPhase(variable string) bool {
	stored := m.variables.Get(variable)
	m.require(stored == nil || isBoolean(stored), "day-phase source has wrong kind: "+variable)
	return isKind(stored, j.True)
}
