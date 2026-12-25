// Package events reproduces the runtime's state-event document rules and lossless payload codec. Only transport
// metadata and cross-document invariants are interpreted; nested game values stay exact source bytes.
package events

import (
	"strings"

	j "companion-core/jsondoc"
	"companion-core/records"
)

// MetadataFields is the exact member list of event metadata, in order.
var MetadataFields = []string{"eventVersion", "journalId", "sequence", "eventId", "type", "occurredAt", "runtimeInstanceId", "adapter", "adapterBindingEpoch", "principal", "logicalOutboxId", "recordSha256", "coreRepairOperationId", "attemptRef", "schemaVersion", "adapterVersion", "settlement", "acceptance", "acknowledgedAt", "compacted"}

// UnseenBaseline is an optional metadata member after the others. It is present, and then true, only on an event whose
// baseline is a state that the journal did not hold as its newest when the event was appended.
const UnseenBaseline = "unseenBaseline"

// metadataFieldsOf lists the metadata members that one document must have, with the optional member if it is present.
func metadataFieldsOf(root *j.Value) []string {
	fields := append([]string{}, MetadataFields...)
	if root.Get(UnseenBaseline) != nil {
		fields = append(fields, UnseenBaseline)
	}
	return fields
}

// ValidateMetadata validates event metadata, and with fullEvent the binding and any retained payload.
func ValidateMetadata(root *j.Value, fullEvent bool) error {
	c := &j.Checker{}
	compacted := c.Boolean(c.Property(root, "compacted"))
	if c.Failed() {
		return c.Err()
	}
	fields := metadataFieldsOf(root)
	if fullEvent {
		fields = append(fields, "payloadBindingSha256")
		if !compacted {
			fields = append(fields, "payload")
		}
	}
	c.Fields(root, fields...)
	c.Require(c.AnyInteger(c.Property(root, "eventVersion")) == 1)
	c.Token(c.Property(root, "journalId"))
	c.Integer(c.Property(root, "sequence"), 1, j.MaximumSequence)
	c.Hex(c.Property(root, "eventId"), 32)
	eventType := c.Choice(c.Property(root, "type"), "state.consumed", "state.snapshot", "state.resync")
	if mark := root.Get(UnseenBaseline); mark != nil {
		// A resync has no baseline, and its reset already discloses the missing history.
		c.Require(mark.Kind == j.True && eventType != "state.resync")
	}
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
	records.CheckRepairToken(c, c.Property(root, "coreRepairOperationId"), eventType == "state.resync")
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
			c.Fields(payload, records.PayloadFields...)
			if !c.Failed() {
				if err := records.ValidatePayload(payload, eventType[6:], adapter, game); err != nil {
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
	c := &j.Checker{}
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
	c := &j.Checker{}
	for _, field := range []string{"type", "principal", "adapter", "logicalOutboxId", "recordSha256", "coreRepairOperationId", "schemaVersion", "adapterVersion"} {
		c.Require(j.DeepEquals(c.Property(original, field), c.Property(metadata, field)))
	}
	c.Require((original.Get(UnseenBaseline) == nil) == (metadata.Get(UnseenBaseline) == nil))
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
