package reply

import (
	"slices"
	"strconv"
	"strings"

	"companion-core/digests"
	j "companion-core/jsondoc"
	"companion-core/warnings"
)

// The states of consumption that a report names: whether the baseline moved, or for a publication whether the record exists.
const (
	None        = "none"
	NotConsumed = "notConsumed"
	Consumed    = "consumed"
	Unknown     = "unknown"
)

// The locks that a failure to lock names.
const (
	CycleStage   = "cycle"
	ConsumeStage = "consume"
)

// The outcome classes that the core decides on. The registry holds the complete lists.
const (
	Success           = "success"
	Config            = "config"
	Busy              = "busy"
	Lock              = "lock"
	StaleTarget       = "stale-target"
	NoSaves           = "no-saves"
	Stability         = "stability"
	Source            = "source"
	Refresh           = "refresh"
	Freshness         = "freshness"
	Compute           = "compute"
	ResetNotConsumed  = "reset-write:not-consumed"
	ResetConsumed     = "reset-write:consumed"
	Protocol          = "protocol"
	Emit              = "emit"
	Delivery          = "delivery"
	Outbox            = "outbox"
	OutboxNotConsumed = "outbox-write:not-consumed"
	SettlementClass   = "settlement"
)

// Reasons that more than one command reports.
const (
	ValidatorFailed = "adapter-validator-infrastructure-failed"
	LockTimeout     = "lock-timeout"
	LockOpenFailed  = "lock-open-failed"
	StdoutFailed    = "stdout-write-failed"
	ResultInvalid   = "attempt-result-invalid"
)

// Failure is why an operation of the core failed, as a class and a reason of the registry.
type Failure struct{ Class, Reason string }

func (f *Failure) Error() string { return f.Class + "/" + f.Reason }

// Diagnostic is the report of a command that failed.
type Diagnostic struct {
	Class       string
	Consumption string
	LockStage   string
	// Source and Generation identify the save and the digest that the command worked on, as far as it knew them.
	Source     *digests.Identity
	Generation string
	Reason     string
	// Attempts is the number of observations that a stability failure made, and otherwise zero.
	Attempts int
	Warnings []warnings.Warning
}

// JSON returns the diagnostic as an object.
func (d Diagnostic) JSON() []byte {
	detail := d.Reason
	if d.Attempts > 0 {
		detail += " [attempts=" + strconv.Itoa(d.Attempts) + "]"
	}
	out := j.NewObject().String("outcomeClass", d.Class).String("consumptionState", d.Consumption).NullableString("lockStage", optional(d.LockStage))
	if d.Source == nil {
		out.Null("sourceIdentity")
	} else {
		out.Raw("sourceIdentity", d.Source.JSON())
	}
	return out.NullableString("generationTimestamp", optional(d.Generation)).String("detail", detail).Raw("warnings", warnings.JSON(d.Warnings)).Bytes()
}

func optional(text string) *string {
	if text == "" {
		return nil
	}
	return &text
}

// Line returns the line that a command prints for a diagnostic. A diagnostic that the reader of the line would refuse
// becomes one that says only that the outcome is unknown.
func (o Operation) Line(d Diagnostic) string {
	document := d.JSON()
	if _, err := o.readDiagnostic(d.Class, string(document)); err != nil {
		d = Diagnostic{Class: Protocol, Consumption: Unknown, Reason: ResultInvalid}
		document = d.JSON()
	}
	return o.frame(d.Class, document)
}

// TurnRootLine returns the line that turn-context prints for a companion root that it cannot use. The command consumed
// nothing, although this reason otherwise means that the outcome is unknown.
func TurnRootLine() string {
	return Turn.frame(Protocol, Diagnostic{Class: Protocol, Consumption: None, Reason: ResultInvalid}.JSON())
}

func (o Operation) frame(class string, document []byte) string {
	return o.prefix() + class + "] " + string(document) + "\n"
}

func (o Operation) prefix() string {
	if o == Turn {
		return "[turn-context:"
	}
	return "[state-event:"
}

// readDiagnostic admits the document of a failure line of a class.
func (o Operation) readDiagnostic(expectedClass, text string) (*j.Value, error) {
	root, err := parse(text, documentByteCap)
	if err != nil {
		return nil, err
	}
	c := &j.Checker{}
	c.Fields(root, "outcomeClass", "consumptionState", "lockStage", "sourceIdentity", "generationTimestamp", "detail", "warnings")
	class := c.Text(c.Property(root, "outcomeClass"))
	consumption := c.Choice(c.Property(root, "consumptionState"), consumptionStates...)
	reasons, known := reasonsOf[o][class]
	c.Require(known && class == expectedClass)
	lockStage := ""
	if lock := c.Property(root, "lockStage"); !c.Failed() && lock.Kind != j.Null {
		lockStage = c.Choice(lock, lockStages[o]...)
	}
	c.Require((class == Busy || class == Lock) == (lockStage != ""))
	detail := c.Text(c.Property(root, "detail"))
	source, generation := c.Property(root, "sourceIdentity"), c.Property(root, "generationTimestamp")
	if c.Failed() {
		return nil, ErrInvalid
	}
	reason, err := detailReason(class, reasons, detail)
	if err != nil {
		return nil, err
	}
	given := provenance{source: source.Kind != j.Null, generation: generation.Kind != j.Null}
	if given.source {
		digests.CheckSourceIdentity(c, source)
	}
	if given.generation {
		c.Utc(generation)
	}
	c.Require(o.consumptionLegal(class, consumption, reason, given) && o.provenanceLegal(class, consumption, lockStage, given))
	c.Accept(warnings.Check(root.Get("warnings"), warnings.TurnOperational))
	if c.Failed() {
		return nil, ErrInvalid
	}
	return root, nil
}

// provenance is what a diagnostic says about the save and the digest that the command worked on.
type provenance struct{ source, generation bool }

var (
	nothing    = provenance{}
	sourceOnly = provenance{source: true}
	complete   = provenance{source: true, generation: true}
)

func (o Operation) consumptionLegal(class, consumption, reason string, known provenance) bool {
	if consumption == Unknown {
		return class == Protocol && reason == ResultInvalid && known == nothing
	}
	if o == Turn {
		switch class {
		case Protocol:
			return true
		case ResetNotConsumed:
			return consumption == NotConsumed
		case ResetConsumed, Delivery:
			return consumption == Consumed
		}
		return consumption == None
	}
	switch consumption {
	case NotConsumed:
		return class == OutboxNotConsumed
	case Consumed:
		return o == Publish && (class == Delivery || class == Protocol && reason == "receipt-invalid")
	}
	// A protocol failure of the settlement and consumer commands is always unknown. One of the publisher can follow a
	// result that consumed nothing.
	return class != OutboxNotConsumed && (o == Publish || class != Protocol)
}

func (o Operation) provenanceLegal(class, consumption, lockStage string, known provenance) bool {
	if o == Settlement || o == Consumer {
		return known == nothing
	}
	switch class {
	case Config, NoSaves:
		return known == nothing
	case Source:
		return !known.generation
	case Stability, "dump", "digest", Refresh:
		return known == sourceOnly
	case Busy, Lock:
		return known == sourceOnly && lockStage == CycleStage || known == complete && lockStage == ConsumeStage
	case Freshness, Compute:
		return known.source
	case Protocol:
		return known == complete || consumption == Unknown && known == nothing
	}
	return known == complete
}

// detailReason reads the reason from a detail. Only the classes of the turn protocol have details with atoms.
func detailReason(class string, reasons []string, detail string) (string, error) {
	reason, suffix, separated := strings.Cut(detail, " ")
	if !slices.Contains(reasons, reason) || separated && !slices.Contains(reasonsOf[Turn][class], reason) || j.RuneCount(detail) > detailScalarCap {
		return "", ErrInvalid
	}
	if separated && !canonicalAtoms(reason, suffix) {
		return "", ErrInvalid
	}
	return reason, nil
}

// canonicalAtoms reports whether a detail's suffix is a bracketed list of the numbers that a reason may carry, each once
// and in their fixed order.
func canonicalAtoms(reason, suffix string) bool {
	if !strings.HasPrefix(suffix, "[") || !strings.HasSuffix(suffix, "]") || len(suffix) < 3 {
		return false
	}
	previous := -1
	for part := range strings.SplitSeq(suffix[1:len(suffix)-1], ",") {
		name, text, found := strings.Cut(part, "=")
		order := slices.Index(atomOrder, name)
		value, err := strconv.ParseInt(text, 10, 64)
		if !found || order <= previous || !slices.Contains(atomNames[reason], name) || err != nil || strconv.FormatInt(value, 10) != text {
			return false
		}
		bounds := atomBounds[name]
		if value < bounds[0] || value > bounds[1] {
			return false
		}
		previous = order
	}
	return true
}
