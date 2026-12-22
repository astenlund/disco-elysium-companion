// Package reply defines what the core's commands print: the receipts and results of the commands that the runtime calls,
// and the diagnostic line of a failure. The commands write through it, and the runtime's helper reads through it.
package reply

import (
	"math"
	"strings"
	"unicode/utf8"

	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/records"
	"companion-core/warnings"
)

// ErrInvalid marks a reply that the grammar refuses.
var ErrInvalid = j.ErrInvalid

// Validate returns the core-reply document for one captured reply of the named operation, or ErrInvalid.
func Validate(operation string, exitCode int64, stdout, stderr string) ([]byte, error) {
	o := Operation(operation)
	if reasonsOf[o] == nil || o == Turn || exitCode != 0 && exitCode != 1 {
		return nil, ErrInvalid
	}
	if len(stdout) > streamByteCap || len(stderr) > streamByteCap || !utf8.ValidString(stdout) || !utf8.ValidString(stderr) {
		return nil, ErrInvalid
	}
	out := j.NewObject().Int("coreReplyVersion", 1).Bool("success", exitCode == 0)
	if exitCode == 0 {
		return o.success(out, stdout, stderr)
	}
	return o.failure(out, stdout, stderr)
}

func (o Operation) success(out *j.ObjectWriter, stdout, stderr string) ([]byte, error) {
	if stderr != "" {
		return nil, ErrInvalid
	}
	document, err := o.readResult(stdout)
	if err != nil {
		return nil, ErrInvalid
	}
	out.Null("class").Null("reason")
	if target := document.Get("target"); o == Publish && target.Kind != j.Null {
		hash, err := records.TargetHash(target)
		if err != nil {
			return nil, ErrInvalid
		}
		out.String("targetIdentitySha256", hash)
	} else {
		out.Null("targetIdentitySha256")
	}
	return out.Raw("data", document.Raw).Bytes(), nil
}

func (o Operation) failure(out *j.ObjectWriter, stdout, stderr string) ([]byte, error) {
	line, ended := strings.CutSuffix(stderr, "\n")
	line, prefixed := strings.CutPrefix(line, o.prefix())
	class, text, delimited := strings.Cut(line, "] ")
	if stdout != "" || !ended || !prefixed || !delimited || strings.ContainsAny(line, "\r\n") {
		return nil, ErrInvalid
	}
	document, err := o.readDiagnostic(class, text)
	if err != nil {
		return nil, ErrInvalid
	}
	reason, _, _ := strings.Cut(document.Get("detail").Str, " ")
	return out.String("class", class).String("reason", reason).Null("targetIdentitySha256").Raw("data", document.Raw).Bytes(), nil
}

func parse(text string, maximum int) (*j.Value, error) {
	if len(text) > maximum {
		return nil, ErrInvalid
	}
	return j.Parse([]byte(text), j.Config)
}

// Admits reports whether a document is a legal result of the operation.
func (o Operation) Admits(document []byte) bool {
	_, err := o.readResult(string(document))
	return err == nil
}

func (o Operation) readResult(text string) (*j.Value, error) {
	maximum := j.Config.Bytes
	if o == Publish {
		maximum = documentByteCap
	}
	root, err := parse(text, maximum)
	if err != nil {
		return nil, err
	}
	c := &j.Checker{}
	switch o {
	case Publish:
		checkReceipt(c, root)
	case Settlement:
		c.Fields(root, "outcome", "logicalOutboxId")
		c.Choice(c.Property(root, "outcome"), settlementOutcomes...)
		if !c.Failed() {
			_, err := j.LogicalSequence(root.Get("logicalOutboxId"))
			c.Accept(err)
		}
	case Consumer:
		c.Fields(root, "owner", "previousOwner", "changed", "baselineRemoved", "abandonedCount")
		c.Choice(c.Property(root, "owner"), owners...)
		c.Choice(c.Property(root, "previousOwner"), previousOwners...)
		c.Boolean(c.Property(root, "changed"))
		c.Boolean(c.Property(root, "baselineRemoved"))
		c.Integer(c.Property(root, "abandonedCount"), 0, math.MaxInt64)
	default:
		return nil, ErrInvalid
	}
	return root, c.Err()
}

func checkReceipt(c *j.Checker, root *j.Value) {
	c.Fields(root, "outcome", "kind", "logicalOutboxId", "sequence", "target", "schemaVersion", "adapterVersion", "game", "baselineApplied", "cacheDegraded", "warnings")
	outcome := c.Choice(c.Property(root, "outcome"), receiptOutcomes...)
	kind, logical, sequence := c.Property(root, "kind"), c.Property(root, "logicalOutboxId"), c.Property(root, "sequence")
	target, applied := c.Property(root, "target"), c.Property(root, "baselineApplied")
	if c.Failed() {
		return
	}
	if outcome == Unchanged {
		c.Require(kind.Kind == j.Null && logical.Kind == j.Null && sequence.Kind == j.Null)
	} else {
		c.Choice(kind, records.Kinds...)
		number, err := j.LogicalSequence(logical)
		c.Accept(err)
		c.Require(c.Integer(sequence, 1, math.MaxInt64) == number)
	}
	if outcome == Replayed {
		c.Require(target.Kind == j.Null)
	} else {
		c.Fields(target, "generatedAt", "source")
		c.Utc(c.Property(target, "generatedAt"))
		digests.CheckSource(c, c.Property(target, "source"))
	}
	if outcome == Committed {
		c.Boolean(applied)
	} else {
		c.Require(applied.Kind == j.Null)
	}
	c.Boolean(c.Property(root, "cacheDegraded"))
	c.Require(c.AnyInteger(c.Property(root, "schemaVersion")) == digests.SchemaVersion)
	c.AnyInteger(c.Property(root, "adapterVersion"))
	c.Text(c.Property(root, "game"))
	c.Accept(warnings.Check(root.Get("warnings"), warnings.Receipt))
}
