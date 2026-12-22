package turn

import (
	"companion-core/adapter"
	"companion-core/consume"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/records"
	"companion-core/reply"
	"companion-core/warnings"
)

// receiptOf returns the document that tells the runtime what a publication did.
func receiptOf(published *consume.Published, config *adapter.Config, list []warnings.Warning) []byte {
	out := j.NewObject().String("outcome", published.Outcome)
	if published.Outcome == reply.Unchanged {
		out.Null("kind").Null("logicalOutboxId").Null("sequence")
	} else {
		out.String("kind", published.Record.Kind).String("logicalOutboxId", published.Record.LogicalID).Int("sequence", published.Record.Sequence)
	}
	if published.Outcome == reply.Replayed {
		out.Null("target")
	} else {
		out.Raw("target", records.Target(published.Target))
	}
	out.Int("schemaVersion", digests.SchemaVersion).Int("adapterVersion", config.AdapterVersion).String("game", config.Game)
	if published.Outcome == reply.Committed {
		out.Bool("baselineApplied", published.BaselineApplied)
	} else {
		out.Null("baselineApplied")
	}
	return out.Bool("cacheDegraded", published.CacheDegraded).Raw("warnings", warnings.JSON(list)).Bytes()
}
