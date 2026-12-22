// Package events reproduces the runtime's state-event document rules and lossless payload codec. Only transport
// metadata and cross-document invariants are interpreted; nested game values stay exact source bytes.
package events

import (
	"strconv"
	"strings"

	"companion-core/digests"
	j "companion-core/jsondoc"
)

// PayloadFields, OutboxFields and MetadataFields are the exact member lists, in order.
var (
	PayloadFields  = []string{"baseline", "sourceFloor", "refresh", "warnings", "baselineReset", "diff", "state"}
	OutboxFields   = append([]string{"stateEventVersion", "logicalOutboxId", "incarnationId", "sequence", "kind", "createdAt", "principal", "repairOperationId", "adapterVersion", "game"}, PayloadFields...)
	MetadataFields = []string{"eventVersion", "journalId", "sequence", "eventId", "type", "occurredAt", "runtimeInstanceId", "adapter", "adapterBindingEpoch", "principal", "logicalOutboxId", "recordSha256", "coreRepairOperationId", "attemptRef", "schemaVersion", "adapterVersion", "settlement", "acceptance", "acknowledgedAt", "compacted"}
)

var recordWarnings = map[string]bool{
	"pipeline-cache-degraded": true, "pipeline-bookkeeping-degraded": true, "pipeline-baseline-unreadable": true, "pipeline-guard-discarded": true,
	"pipeline-current-self-healed": true, "diff-exclude-path-unused": true, "pipeline-cleanup-degraded": true, "pipeline-reaper-discovery-limit-exceeded": true,
}

// checker adds the state-event rules to the shared ones.
type checker struct{ j.Checker }

// ValidateOutbox validates a core outbox record; a nonzero expectedSequence must match.
func ValidateOutbox(root *j.Value, expectedSequence int64) error {
	c := &checker{}
	c.Fields(root, OutboxFields...)
	c.Require(c.AnyInteger(c.Property(root, "stateEventVersion")) == 1)
	incarnation := c.Hex(c.Property(root, "incarnationId"), 32)
	sequence := c.Integer(c.Property(root, "sequence"), 1, j.MaximumSequence)
	c.Require(expectedSequence == 0 || sequence == expectedSequence)
	if !c.Failed() {
		c.Require(c.Text(c.Property(root, "logicalOutboxId")) == incarnation+"-"+strconv.FormatInt(sequence, 10))
	}
	kind := c.Choice(c.Property(root, "kind"), "consumed", "snapshot", "resync")
	c.Utc(c.Property(root, "createdAt"))
	c.Token(c.Property(root, "principal"))
	c.repairToken(c.Property(root, "repairOperationId"), kind == "resync")
	version := c.AnyInteger(c.Property(root, "adapterVersion"))
	game := c.Text(c.Property(root, "game"))
	if c.Failed() {
		return c.Err()
	}
	return validatePayload(root, kind, version, game)
}

// ValidateMetadata validates event metadata, and with fullEvent the binding and any retained payload.
func ValidateMetadata(root *j.Value, fullEvent bool) error {
	c := &checker{}
	compacted := c.Boolean(c.Property(root, "compacted"))
	if c.Failed() {
		return c.Err()
	}
	switch {
	case !fullEvent:
		c.Fields(root, MetadataFields...)
	case compacted:
		c.Fields(root, append(append([]string{}, MetadataFields...), "payloadBindingSha256")...)
	default:
		c.Fields(root, append(append([]string{}, MetadataFields...), "payloadBindingSha256", "payload")...)
	}
	c.Require(c.AnyInteger(c.Property(root, "eventVersion")) == 1)
	c.Token(c.Property(root, "journalId"))
	c.Integer(c.Property(root, "sequence"), 1, j.MaximumSequence)
	c.Hex(c.Property(root, "eventId"), 32)
	eventType := c.Choice(c.Property(root, "type"), "state.consumed", "state.snapshot", "state.resync")
	c.Utc(c.Property(root, "occurredAt"))
	c.Hex(c.Property(root, "runtimeInstanceId"), 32)
	c.Hex(c.Property(root, "adapterBindingEpoch"), 32)
	c.Token(c.Property(root, "principal"))
	game := c.Text(c.Property(root, "adapter"))
	if !c.Failed() {
		_, err := j.LogicalSequence(c.Property(root, "logicalOutboxId"))
		c.Accept(err)
	}
	c.Hex(c.Property(root, "recordSha256"), 64)
	c.repairToken(c.Property(root, "coreRepairOperationId"), eventType == "state.resync")
	association := c.Property(root, "attemptRef")
	if !c.Failed() && association.Kind != j.Null {
		c.Require(eventType == "state.resync")
		c.Fields(association, "operationId", "attemptOrdinal")
		operation := c.Text(c.Property(association, "operationId"))
		c.Require(strings.HasPrefix(operation, "jr-") && j.IsHex(operation[min(3, len(operation)):], 32))
		c.Integer(c.Property(association, "attemptOrdinal"), 0, j.MaximumSequence)
	}
	schema := c.AnyInteger(c.Property(root, "schemaVersion"))
	adapter := c.AnyInteger(c.Property(root, "adapterVersion"))
	settlement := c.Choice(c.Property(root, "settlement"), "pending", "accepted", "unknown")
	acceptance := c.Property(root, "acceptance")
	if !c.Failed() && acceptance.Kind != j.Null {
		c.Fields(acceptance, "journalId", "eventId", "generation")
		c.Token(c.Property(acceptance, "journalId"))
		c.Token(c.Property(acceptance, "eventId"))
		c.Hex(c.Property(acceptance, "generation"), 32)
	}
	c.Require(settlement != "accepted" || acceptance.Kind != j.Null)
	acknowledged := c.Property(root, "acknowledgedAt")
	if !c.Failed() && acknowledged.Kind != j.Null {
		c.Utc(acknowledged)
	}
	if !c.Failed() && fullEvent {
		c.Hex(c.Property(root, "payloadBindingSha256"), 64)
		if !c.Failed() && !compacted {
			payload := c.Property(root, "payload")
			c.Fields(payload, PayloadFields...)
			if !c.Failed() {
				if err := validatePayload(payload, eventType[6:], adapter, game); err != nil {
					return err
				}
				c.Require(c.AnyInteger(c.Property(c.Property(payload, "state"), "schemaVersion")) == schema)
			}
		}
	}
	return c.Err()
}

// CorrelateSource requires creation metadata to describe its source record.
func CorrelateSource(source, metadata *j.Value) error {
	c := &checker{}
	c.Require(c.Text(c.Property(metadata, "logicalOutboxId")) == c.Text(c.Property(source, "logicalOutboxId")))
	c.Require(c.Text(c.Property(metadata, "type")) == "state."+c.Text(c.Property(source, "kind")))
	c.Require(c.Text(c.Property(metadata, "principal")) == c.Text(c.Property(source, "principal")))
	c.Require(c.Text(c.Property(metadata, "adapter")) == c.Text(c.Property(source, "game")))
	c.Require(j.DeepEquals(c.Property(metadata, "coreRepairOperationId"), c.Property(source, "repairOperationId")))
	c.Require(c.AnyInteger(c.Property(metadata, "adapterVersion")) == c.AnyInteger(c.Property(source, "adapterVersion")))
	c.Require(c.AnyInteger(c.Property(metadata, "schemaVersion")) == c.AnyInteger(c.Property(c.Property(source, "state"), "schemaVersion")))
	settlement := c.Property(metadata, "settlement")
	c.Require(settlement.Kind == j.String && settlement.Str == "pending" && c.Property(metadata, "acceptance").Kind == j.Null)
	c.Require(c.Property(metadata, "acknowledgedAt").Kind == j.Null && !c.Boolean(c.Property(metadata, "compacted")))
	return c.Err()
}

// CorrelateRewrite requires rewrite metadata to keep the original's identity fields.
func CorrelateRewrite(original, metadata *j.Value) error {
	c := &checker{}
	for _, field := range []string{"type", "principal", "adapter", "logicalOutboxId", "recordSha256", "coreRepairOperationId", "schemaVersion", "adapterVersion"} {
		c.Require(j.DeepEquals(c.Property(original, field), c.Property(metadata, field)))
	}
	reference := c.Property(original, "attemptRef")
	c.Require(reference.Kind == j.Null || j.DeepEquals(reference, c.Property(metadata, "attemptRef")))
	acceptance := c.Property(original, "acceptance")
	if !c.Failed() && acceptance.Kind != j.Null {
		next := c.Property(metadata, "acceptance")
		c.Require(next.Kind == j.Object)
		for _, field := range []string{"journalId", "eventId"} {
			c.Require(j.DeepEquals(c.Property(acceptance, field), c.Property(next, field)))
		}
	}
	return c.Err()
}

func validatePayload(root *j.Value, kind string, adapterVersion int64, game string) error {
	c := &checker{}
	baseline := c.Property(root, "baseline")
	if !c.Failed() && baseline.Kind != j.Null {
		c.Fields(baseline, "generatedAt", "source")
		c.Utc(c.Property(baseline, "generatedAt"))
		digests.CheckSource(&c.Checker, c.Property(baseline, "source"))
	}
	floor := c.Property(root, "sourceFloor")
	digests.CheckSourceIdentity(&c.Checker, floor)
	refresh := c.Property(root, "refresh")
	c.Fields(refresh, "attempted", "commitObserved", "attempts")
	attempts := c.Integer(c.Property(refresh, "attempts"), 0, 3)
	attempted := c.Boolean(c.Property(refresh, "attempted"))
	c.Require(attempted == (attempts > 0) && (!c.Boolean(c.Property(refresh, "commitObserved")) || attempted))
	c.warnings(c.Property(root, "warnings"))
	reset := c.Boolean(c.Property(root, "baselineReset"))
	state := c.Property(root, "state")
	diff := c.Property(root, "diff")
	source := c.Property(state, "source")
	digests.CheckSource(&c.Checker, source)
	digests.CheckSource(&c.Checker, c.Property(diff, "currentSource"))
	c.Require(j.DeepEquals(source, c.Property(diff, "currentSource")))
	generated := c.Utc(c.Property(state, "generatedAt"))
	c.Require(c.Utc(c.Property(diff, "currentGeneratedAt")) == generated)
	c.Require(c.AnyInteger(c.Property(state, "schemaVersion")) == c.AnyInteger(c.Property(diff, "schemaVersion")))
	c.Require(c.AnyInteger(c.Property(state, "adapterVersion")) == adapterVersion && c.AnyInteger(c.Property(diff, "adapterVersion")) == adapterVersion)
	c.Require(c.Text(c.Property(state, "game")) == game && c.Text(c.Property(diff, "game")) == game)
	c.Require(c.Text(c.Property(floor, "domainId")) == c.Text(c.Property(source, "domainId")))
	if c.Failed() {
		return c.Err()
	}
	sourceSaved, floorSaved := c.Utc(c.Property(source, "savedAt")), c.Utc(c.Property(floor, "savedAt"))
	order := j.CompareOrdinal(sourceSaved, floorSaved)
	c.Require(order > 0 || order == 0 && j.CompareOrdinal(c.Text(c.Property(source, "saveFile")), c.Text(c.Property(floor, "saveFile"))) >= 0)
	diffBaseline := c.Property(diff, "baselineGeneratedAt")
	c.Require(reset == (baseline.Kind == j.Null) && reset == (diffBaseline.Kind == j.Null))
	targetEqualsBaseline := false
	if !c.Failed() && baseline.Kind != j.Null {
		baselineTime := c.Utc(c.Property(baseline, "generatedAt"))
		c.Require(c.Utc(diffBaseline) == baselineTime)
		targetEqualsBaseline = baselineTime == generated && j.DeepEquals(c.Property(baseline, "source"), source)
	}
	if c.Failed() {
		return c.Err()
	}
	c.Require(kind != "consumed" || !targetEqualsBaseline)
	if kind == "snapshot" {
		c.Require(targetEqualsBaseline && !reset && c.emptyDiff(diff))
	}
	if kind == "resync" {
		c.Require(reset && c.emptyDiff(diff))
	}
	return c.Err()
}

func (c *checker) repairToken(v *j.Value, resync bool) {
	if resync {
		c.Token(v)
	} else {
		c.Require(v.Kind == j.Null)
	}
}

func (c *checker) warnings(v *j.Value) {
	c.Require(v.Kind == j.Array)
	if c.Failed() {
		return
	}
	previous := ""
	first := true
	for _, warning := range v.Items {
		c.Fields(warning, "code", "detail")
		code := c.Text(c.Property(warning, "code"))
		detailValue := c.Property(warning, "detail")
		var detail *string
		if detailValue.Kind != j.Null {
			text := c.Text(detailValue)
			detail = &text
		}
		if c.Failed() {
			return
		}
		c.Require(recordWarnings[code])
		switch code {
		case "pipeline-reaper-discovery-limit-exceeded":
			c.Require(detail != nil && (*detail == "tmp" || *detail == "state"))
		case "diff-exclude-path-unused":
			c.Require(detail != nil && strings.HasPrefix(*detail, "/"))
		default:
			c.Require(detail == nil)
		}
		key := code + "\x00"
		if detail != nil {
			key += *detail
		}
		c.Require(first || j.CompareOrdinal(previous, key) < 0)
		previous, first = key, false
	}
}

func (c *checker) emptyDiff(v *j.Value) bool {
	character := c.Property(v, "character")
	inventory := c.Property(v, "inventory")
	objectives := c.Property(v, "objectives")
	if c.Failed() {
		return false
	}
	return !c.Boolean(c.Property(v, "hasChanges")) && !c.Boolean(c.Property(v, "hasUnrepresentedChanges")) && c.Property(v, "sessionChange").Kind == j.Null &&
		j.IsEmptyArray(c.Property(objectives, "added")) && j.IsEmptyArray(c.Property(objectives, "removed")) && j.IsEmptyArray(c.Property(objectives, "statusChanged")) &&
		c.AnyInteger(c.Property(character, "levelDelta")) == 0 && c.AnyInteger(c.Property(character, "xpDelta")) == 0 && c.Decimal(c.Property(character, "moneyDelta")).IsZero() &&
		j.IsEmptyArray(c.Property(character, "skillChanges")) && j.IsEmptyArray(c.Property(inventory, "gained")) && j.IsEmptyArray(c.Property(inventory, "lost")) &&
		!c.Boolean(c.Property(inventory, "equippedChanged")) && j.IsEmptyArray(c.Property(v, "extraChanges"))
}
