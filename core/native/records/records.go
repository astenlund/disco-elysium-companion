// Package records defines the outbox record, the durable form in which the core hands a change of state to the runtime.
// The core writes and reads whole records, and the runtime's helper applies the same rules to the parts that it stores.
package records

import (
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strconv"

	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/warnings"
)

// Version is the version of the record's shape.
const Version = 1

// The kinds of record.
const (
	Consumed = "consumed"
	Snapshot = "snapshot"
	Resync   = "resync"
)

// Kinds lists the kinds of record.
var Kinds = []string{Consumed, Snapshot, Resync}

// PayloadFields and Fields are the exact member lists, in order.
var (
	PayloadFields = []string{"baseline", "sourceFloor", "refresh", "warnings", "baselineReset", "diff", "state"}
	Fields        = append([]string{"stateEventVersion", "logicalOutboxId", "incarnationId", "sequence", "kind", "createdAt", "principal", "repairOperationId", "adapterVersion", "game"}, PayloadFields...)
)

// Warnings is the profile of the warnings that a record carries.
var Warnings = slices.DeleteFunc(slices.Clone(warnings.Envelope), func(code string) bool { return code == warnings.CacheFallback })

// checker adds the rules of records to the shared ones.
type checker struct{ j.Checker }

// Record is an admitted record.
type Record struct {
	LogicalID         string
	IncarnationID     string
	Sequence          int64
	Kind              string
	RepairOperationID string
	// Baseline identifies the digest that the record starts from, or is a null value.
	Baseline *j.Value
	State    *j.Value
}

// LogicalID joins the parts of a record's identifier.
func LogicalID(incarnation string, sequence int64) string {
	return incarnation + "-" + strconv.FormatInt(sequence, 10)
}

// Read admits a complete record, including the digest and the diff inside it. A nonzero expectedSequence must match.
func Read(data []byte, expectedSequence int64) (*Record, error) {
	root, err := j.Parse(data, j.StateEvent)
	if err != nil {
		return nil, err
	}
	if err := Validate(root, expectedSequence); err != nil {
		return nil, err
	}
	if _, err := digests.ReadDiff(root.Get("diff").Raw); err != nil {
		return nil, err
	}
	state, err := digests.ReadDigest(root.Get("state").Raw)
	if err != nil {
		return nil, err
	}
	sequence, err := j.AnyInteger(root.Get("sequence"))
	if err != nil {
		return nil, err
	}
	return &Record{
		LogicalID:         root.Get("logicalOutboxId").Str,
		IncarnationID:     root.Get("incarnationId").Str,
		Sequence:          sequence,
		Kind:              root.Get("kind").Str,
		RepairOperationID: root.Get("repairOperationId").Str,
		Baseline:          root.Get("baseline"),
		State:             state,
	}, nil
}

// SameTarget reports whether two values with a generation time and a source describe the same digest.
func SameTarget(left, right *j.Value) bool {
	return left.Get("generatedAt").Str == right.Get("generatedAt").Str && j.DeepEquals(left.Get("source"), right.Get("source"))
}

// Target returns the generation time and the source of a digest as an object.
func Target(digest *j.Value) []byte {
	return j.NewObject().String("generatedAt", digest.Get("generatedAt").Str).Raw("source", j.Compact(digest.Get("source"))).Bytes()
}

// SHA256 returns the lowercase hexadecimal digest of data.
func SHA256(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// Validate checks everything in a record except the content of its digest and its diff. A nonzero expectedSequence must
// match.
func Validate(root *j.Value, expectedSequence int64) error {
	c := &checker{}
	c.Fields(root, Fields...)
	c.Require(c.AnyInteger(c.Property(root, "stateEventVersion")) == Version)
	incarnation := c.Hex(c.Property(root, "incarnationId"), 32)
	sequence := c.Integer(c.Property(root, "sequence"), 1, j.MaximumSequence)
	c.Require(expectedSequence == 0 || sequence == expectedSequence)
	if !c.Failed() {
		c.Require(c.Text(c.Property(root, "logicalOutboxId")) == LogicalID(incarnation, sequence))
	}
	kind := c.Choice(c.Property(root, "kind"), Kinds...)
	c.Utc(c.Property(root, "createdAt"))
	c.Token(c.Property(root, "principal"))
	CheckRepairToken(&c.Checker, c.Property(root, "repairOperationId"), kind == Resync)
	version := c.AnyInteger(c.Property(root, "adapterVersion"))
	game := c.Text(c.Property(root, "game"))
	if c.Failed() {
		return c.Err()
	}
	return ValidatePayload(root, kind, version, game)
}

// ValidatePayload checks the payload members of a record of a kind.
func ValidatePayload(root *j.Value, kind string, adapterVersion int64, game string) error {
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
	c.Accept(warnings.Check(c.Property(root, "warnings"), Warnings))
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
	c.Require(kind != Consumed || !targetEqualsBaseline)
	if kind == Snapshot {
		c.Require(targetEqualsBaseline && !reset && c.emptyDiff(diff))
	}
	if kind == Resync {
		c.Require(reset && c.emptyDiff(diff))
	}
	return c.Err()
}

// CheckRepairToken requires a repair token for a resync and a null value for every other kind.
func CheckRepairToken(c *j.Checker, v *j.Value, resync bool) {
	if resync {
		c.Token(v)
	} else {
		c.Require(v.Kind == j.Null)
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

// TargetHash is the identity digest of a state's target save.
func TargetHash(state *j.Value) (string, error) {
	source := state.Get("source")
	generated := state.Get("generatedAt")
	if source == nil || generated == nil || generated.Kind != j.String {
		return "", j.ErrInvalid
	}
	out := j.NewObject().String("generatedAt", generated.Str)
	for _, field := range []string{"domainId", "saveFile", "savedAt", "contentSha256"} {
		value := source.Get(field)
		if value == nil || value.Kind != j.String {
			return "", j.ErrInvalid
		}
		out.String(field, value.Str)
	}
	length, err := j.Integer(source.Get("byteLength"), 1, 1<<63-1)
	if err != nil {
		return "", err
	}
	out.Int("byteLength", length)
	return SHA256(out.Bytes()), nil
}
