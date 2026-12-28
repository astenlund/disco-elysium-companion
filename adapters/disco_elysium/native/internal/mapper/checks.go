package mapper

import (
	j "companion-core/jsondoc"

	"disco-elysium-adapter/internal/semantics"
)

// admitChecks checks the three lists of white checks. WhiteCheckCache holds the checks that the player failed and cannot
// try yet. ReopenedWhiteChecksByActorName holds the checks that the game opened again after a failure. It has an object for
// each person or object, which holds a list of entries for each check id.
func admitChecks(c *reasons, holder *j.Value) {
	seen, failed, reopened := holder.Get("SeenWhiteCheckCache"), holder.Get("WhiteCheckCache"), holder.Get("ReopenedWhiteChecksByActorName")
	c.require(isKind(seen, j.Object), "dump seen white-check cache is missing")
	for _, check := range members(seen) {
		c.require(check.Value.Kind == j.Object, "dump seen white-check entry has wrong kind")
		onlySeen := check.Value.Get("isOnlySeen")
		c.require(onlySeen == nil || isBoolean(onlySeen), "dump seen white-check Boolean has wrong kind")
	}
	c.require(isKind(failed, j.Object), "dump failed white-check cache is missing")
	for _, check := range members(failed) {
		c.require(check.Value.Kind == j.Object, "dump failed white-check entry has wrong kind")
	}
	c.require(isKind(reopened, j.Object), "dump reopened white-check lists are missing")
	for _, owner := range members(reopened) {
		c.require(owner.Value.Kind == j.Object, "dump reopened white-check owner has wrong kind")
		for _, list := range members(owner.Value) {
			c.require(list.Value.Kind == j.Array, "dump reopened white-check list has wrong kind")
			for _, check := range items(list.Value) {
				c.require(check.Kind == j.Object, "dump reopened white-check entry has wrong kind")
			}
		}
	}
}

// ownerField is the title of the actor field that holds the name.
const ownerField = "Name"

// listedCheck is what the digest says about one white check. The save also stores conditions and modifier texts with a
// check. They can name things that the player has not found, so the mapper never reads them.
type listedCheck struct {
	skill, status string
	owner         *string
}

// whiteChecks maps the checks that the save lists and counts them by status.
func (m *mapping) whiteChecks() []byte {
	holder := m.world.Get("failedWhiteChecksHolder")
	listed := map[string]listedCheck{}
	// A later status replaces an earlier one. A check that the save holds in two lists therefore gets the status that lets
	// the player do more.
	for _, check := range members(holder.Get("SeenWhiteCheckCache")) {
		// An entry without this mark is not only seen, and this list does not say what else it is.
		status := semantics.CheckUnspecified
		if isKind(check.Value.Get("isOnlySeen"), j.True) {
			status = semantics.CheckSeen
		}
		m.listCheck(listed, check.Value, status)
	}
	for _, check := range members(holder.Get("WhiteCheckCache")) {
		m.listCheck(listed, check.Value, semantics.CheckFailed)
	}
	for _, owner := range members(holder.Get("ReopenedWhiteChecksByActorName")) {
		for _, list := range members(owner.Value) {
			for _, check := range items(list.Value) {
				m.listCheck(listed, check, semantics.CheckRetryable)
			}
		}
	}
	var ids []string
	counts := map[string]int64{}
	for id, check := range listed {
		ids = append(ids, id)
		counts[check.status]++
	}
	j.SortOrdinal(ids)
	entries := j.NewObject()
	for _, id := range ids {
		check := listed[id]
		entries.Raw(id, j.NewObject().String("skill", check.skill).String("status", check.status).NullableString("owner", check.owner).Bytes())
	}
	result := j.NewObject()
	for _, status := range semantics.CheckStatuses {
		result.Int(status, counts[status])
	}
	return result.Raw("listed", entries.Bytes()).Bytes()
}

func (m *mapping) listCheck(listed map[string]listedCheck, check *j.Value, status string) {
	id, skill := check.Get("FlagName"), check.Get("SkillType")
	m.require(isText(id) && isKind(skill, j.String), "white-check source has no id or skill")
	if m.err != nil {
		return
	}
	name, err := displayName(m.vendored.skills, skill.Str, "white-check skill")
	if err != nil {
		m.err = err
		return
	}
	listed[id.Str] = listedCheck{skill: name.Str, status: status, owner: ownerName(check.Get("Actor"))}
}

// ownerName reads the name of the person or object that a check belongs to. The save gives no name for some checks.
func ownerName(actor *j.Value) *string {
	for _, field := range items(actor.Get("fields")) {
		title, value := field.Get("title"), field.Get("value")
		if isKind(title, j.String) && title.Str == ownerField && isText(value) {
			return &value.Str
		}
	}
	return nil
}
