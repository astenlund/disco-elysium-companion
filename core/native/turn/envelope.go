package turn

import (
	"companion-core/adapter"
	"companion-core/consume"
	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/warnings"
)

const envelopeVersion = 2

// envelopeOf returns the document that the direct route gets for a change. The budgets of a digest and of a diff keep it
// within the budget of an envelope.
func envelopeOf(change *consume.Change, acquired consume.Acquisition, config *adapter.Config, list []warnings.Warning) []byte {
	return j.NewObject().Int("turnContextVersion", envelopeVersion).Int("adapterVersion", config.AdapterVersion).String("game", config.Game).
		Raw("sourceFloor", acquired.Floor.JSON()).Raw("refresh", acquired.RefreshJSON()).Raw("warnings", warnings.JSON(list)).
		Bool("baselineReset", change.Diff.Get("baselineGeneratedAt").Kind == j.Null).Bool("cacheDegraded", change.Consumed && change.Reason != "").
		Raw("diff", j.Compact(change.Diff)).Raw("state", j.Compact(change.State)).Bytes()
}

// admitEnvelope reads a finished envelope back and admits its state under a configuration.
func admitEnvelope(document []byte, config *adapter.Config) error {
	digest, err := readEnvelope(document)
	if err != nil {
		return err
	}
	return config.Admit(digest)
}

// readEnvelope applies every rule that needs no configuration, and returns the state.
func readEnvelope(document []byte) (*j.Value, error) {
	root, err := j.Parse(document, j.TurnContext)
	if err != nil {
		return nil, err
	}
	c := &j.Checker{}
	c.Fields(root, "turnContextVersion", "adapterVersion", "game", "sourceFloor", "refresh", "warnings", "baselineReset", "cacheDegraded", "diff", "state")
	c.Require(c.AnyInteger(c.Property(root, "turnContextVersion")) == envelopeVersion)
	version := c.AnyInteger(c.Property(root, "adapterVersion"))
	game := c.Text(c.Property(root, "game"))
	digests.CheckSourceIdentity(c, c.Property(root, "sourceFloor"))
	refresh := c.Property(root, "refresh")
	c.Fields(refresh, "attempted", "commitObserved", "attempts")
	attempted, committed := c.Boolean(c.Property(refresh, "attempted")), c.Boolean(c.Property(refresh, "commitObserved"))
	attempts := c.Integer(c.Property(refresh, "attempts"), 0, passes)
	c.Require(attempted == (attempts > 0) && (attempted || !committed))
	reset := c.Boolean(c.Property(root, "baselineReset"))
	c.Boolean(c.Property(root, "cacheDegraded"))
	if c.Failed() {
		return nil, c.Err()
	}
	c.Accept(warnings.Check(root.Get("warnings"), warnings.Envelope))
	diff, err := digests.ReadDiff(root.Get("diff").Raw)
	c.Accept(err)
	digest, err := digests.ReadDigest(root.Get("state").Raw)
	c.Accept(err)
	if c.Failed() {
		return nil, c.Err()
	}
	c.Require(c.AnyInteger(diff.Get("adapterVersion")) == version && c.AnyInteger(digest.Get("adapterVersion")) == version)
	c.Require(diff.Get("game").Str == game && digest.Get("game").Str == game)
	c.Require(diff.Get("currentGeneratedAt").Str == digest.Get("generatedAt").Str && j.DeepEquals(diff.Get("currentSource"), digest.Get("source")))
	order, comparable := digests.IdentityOf(digest.Get("source")).Compare(digests.IdentityOf(root.Get("sourceFloor")))
	c.Require(comparable && order >= 0)
	c.Require(reset == (diff.Get("baselineGeneratedAt").Kind == j.Null))
	return digest, c.Err()
}
