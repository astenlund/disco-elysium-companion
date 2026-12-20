// Package corereply validates the reply of a core entry script, as the retired PowerShell Convert-CoreReply did, and
// renders the version-1 core-reply document that CoreClient reads.
//
// The runtime owns the envelope rules: how the exit code pairs with the two streams, the stream bounds, and the framing
// of a failure line. The documents inside follow the core's own readers, which stay the grammar's authority.
package corereply

import (
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"companion-helper/internal/events"
	j "companion-helper/internal/jsondoc"
)

// ErrInvalid marks a reply that the grammar refuses.
var ErrInvalid = j.ErrInvalid

const failurePrefix = "[state-event:"

// Validate returns the core-reply document for one captured reply of the named operation, or ErrInvalid.
func Validate(operation string, exitCode int64, stdout, stderr string) ([]byte, error) {
	if _, known := stateEventReasons[operation]; !known || exitCode != 0 && exitCode != 1 {
		return nil, ErrInvalid
	}
	if len(stdout) > streamByteCap || len(stderr) > streamByteCap || !utf8.ValidString(stdout) || !utf8.ValidString(stderr) {
		return nil, ErrInvalid
	}
	out := j.NewObject().Int("coreReplyVersion", 1).Bool("success", exitCode == 0)
	if exitCode == 0 {
		return success(out, operation, stdout, stderr)
	}

	return failure(out, operation, stdout, stderr)
}

func success(out *j.ObjectWriter, operation, stdout, stderr string) ([]byte, error) {
	if stderr != "" {
		return nil, ErrInvalid
	}
	var document *j.Value
	var err error
	switch operation {
	case "Publish":
		document, err = readReceipt(stdout)
	case "Settlement":
		document, err = readSettlement(stdout)
	default:
		document, err = readConsumer(stdout)
	}
	if err != nil {
		return nil, ErrInvalid
	}
	out.Null("class").Null("reason")
	if target := document.Get("target"); operation == "Publish" && target.Kind != j.Null {
		hash, err := events.TargetHash(target)
		if err != nil {
			return nil, ErrInvalid
		}
		out.String("targetIdentitySha256", hash)
	} else {
		out.Null("targetIdentitySha256")
	}

	return out.Raw("data", document.Raw).Bytes(), nil
}

func failure(out *j.ObjectWriter, operation, stdout, stderr string) ([]byte, error) {
	if stdout != "" || !strings.HasSuffix(stderr, "\n") {
		return nil, ErrInvalid
	}
	line := stderr[:len(stderr)-1]
	if strings.ContainsAny(line, "\r\n") || !strings.HasPrefix(line, failurePrefix) {
		return nil, ErrInvalid
	}
	delimiter := strings.Index(line, "] ")
	if delimiter < len(failurePrefix) {
		return nil, ErrInvalid
	}
	class := line[len(failurePrefix):delimiter]
	document, err := readDiagnostic(operation, class, line[delimiter+2:])
	if err != nil {
		return nil, ErrInvalid
	}
	reason, _, _ := strings.Cut(document.Get("detail").Str, " ")

	return out.String("class", class).String("reason", reason).Null("targetIdentitySha256").Raw("data", document.Raw).Bytes(), nil
}

// parse reads a document as the core's JSON reader does under its config budget.
func parse(text string) (*j.Value, error) {
	if len(text) > j.Config.Bytes {
		return nil, ErrInvalid
	}

	return j.Parse([]byte(text), j.Config)
}

// readReceipt is Read-StateEventReceipt without an adapter configuration to compare against.
func readReceipt(text string) (*j.Value, error) {
	if len(text) > stateEventDocumentByteCap {
		return nil, ErrInvalid
	}
	root, err := parse(text)
	if err != nil {
		return nil, err
	}
	if err := j.Fields(root, "outcome", "kind", "logicalOutboxId", "sequence", "target", "schemaVersion", "adapterVersion", "game", "baselineApplied", "cacheDegraded", "warnings"); err != nil {
		return nil, err
	}
	if err := receiptResultFields(root); err != nil {
		return nil, err
	}
	if schema, err := j.AnyInteger(root.Get("schemaVersion")); err != nil || schema != coreSchemaVersion {
		return nil, ErrInvalid
	}
	if _, err := j.AnyInteger(root.Get("adapterVersion")); err != nil {
		return nil, err
	}
	if _, err := j.Text(root.Get("game")); err != nil {
		return nil, err
	}
	if err := warningArray(root.Get("warnings"), receiptWarnings); err != nil {
		return nil, err
	}

	return root, nil
}

// receiptResultFields is Test-StateEventReceiptResultFields.
func receiptResultFields(root *j.Value) error {
	outcome, err := j.Choice(root.Get("outcome"), "committed", "unchanged", "replayed")
	if err != nil {
		return err
	}
	kind, logical, sequence, target, applied := root.Get("kind"), root.Get("logicalOutboxId"), root.Get("sequence"), root.Get("target"), root.Get("baselineApplied")
	if outcome == "committed" || outcome == "replayed" {
		if _, err := j.Choice(kind, recordKinds...); err != nil {
			return err
		}
		logicalSequence, err := j.LogicalSequence(logical)
		if err != nil {
			return err
		}
		value, err := j.Integer(sequence, 1, 1<<63-1)
		if err != nil || value != logicalSequence {
			return ErrInvalid
		}
	} else if kind.Kind != j.Null || logical.Kind != j.Null || sequence.Kind != j.Null {
		return ErrInvalid
	}
	if outcome == "committed" || outcome == "unchanged" {
		if err := j.Fields(target, "generatedAt", "source"); err != nil {
			return err
		}
		if _, err := j.Utc(target.Get("generatedAt")); err != nil {
			return err
		}
		if err := saveSource(target.Get("source")); err != nil {
			return err
		}
	} else if target.Kind != j.Null {
		return ErrInvalid
	}
	if outcome == "committed" {
		if _, err := j.Boolean(applied); err != nil {
			return err
		}
	} else if applied.Kind != j.Null {
		return ErrInvalid
	}
	_, err = j.Boolean(root.Get("cacheDegraded"))

	return err
}

// sourceIdentityGrammar is Test-SourceIdentityGrammar.
func sourceIdentityGrammar(source *j.Value) error {
	if _, err := j.Hex(source.Get("domainId"), 64); err != nil {
		return err
	}
	saveFile, err := j.Text(source.Get("saveFile"))
	if err != nil || strings.ContainsAny(saveFile, `\/`) {
		return ErrInvalid
	}
	_, err = j.Utc(source.Get("savedAt"))

	return err
}

// sourceIdentity is Test-SourceIdentityFields, the identity a diagnostic carries.
func sourceIdentity(source *j.Value) error {
	if err := j.Fields(source, "domainId", "saveFile", "savedAt"); err != nil {
		return err
	}

	return sourceIdentityGrammar(source)
}

// saveSource is Test-Source, the identity and content of a receipt's target save.
func saveSource(source *j.Value) error {
	if err := j.Fields(source, "domainId", "saveFile", "savedAt", "byteLength", "contentSha256"); err != nil {
		return err
	}
	if err := sourceIdentityGrammar(source); err != nil {
		return err
	}
	if _, err := j.Hex(source.Get("contentSha256"), 64); err != nil {
		return err
	}
	_, err := j.Integer(source.Get("byteLength"), 1, 1<<63-1)

	return err
}

// warningArray is Test-StateEventWarningArray, and with the TurnOperational codes Assert-TurnContextWarnings.
func warningArray(array *j.Value, codes []string) error {
	if array.Kind != j.Array {
		return ErrInvalid
	}
	previous := ""
	for index, warning := range array.Items {
		if err := j.Fields(warning, "code", "detail"); err != nil {
			return err
		}
		code, err := j.Text(warning.Get("code"))
		if err != nil {
			return err
		}
		var detail *string
		if element := warning.Get("detail"); element.Kind != j.Null {
			text, err := j.Text(element)
			if err != nil {
				return err
			}
			detail = &text
		}
		if !slices.Contains(codes, code) || !warningDetailLegal(code, detail) {
			return ErrInvalid
		}
		key := code + "\x00"
		if detail != nil {
			key += *detail
		}
		if index > 0 && previous >= key {
			return ErrInvalid
		}
		previous = key
	}

	return nil
}

func warningDetailLegal(code string, detail *string) bool {
	switch code {
	case "pipeline-reaper-discovery-limit-exceeded":
		return detail != nil && (*detail == "tmp" || *detail == "state")
	case "diff-exclude-path-unused":
		return detail != nil && strings.HasPrefix(*detail, "/")
	}

	return detail == nil
}

// readSettlement is Read-StateEventSettlementResult.
func readSettlement(text string) (*j.Value, error) {
	root, err := parse(text)
	if err != nil {
		return nil, err
	}
	if err := j.Fields(root, "outcome", "logicalOutboxId"); err != nil {
		return nil, err
	}
	if _, err := j.Choice(root.Get("outcome"), "settled", "already-settled"); err != nil {
		return nil, err
	}
	if _, err := j.LogicalSequence(root.Get("logicalOutboxId")); err != nil {
		return nil, err
	}

	return root, nil
}

// readConsumer is Read-CompanionConsumerResult.
func readConsumer(text string) (*j.Value, error) {
	root, err := parse(text)
	if err != nil {
		return nil, err
	}
	if err := j.Fields(root, "owner", "previousOwner", "changed", "baselineRemoved", "abandonedCount"); err != nil {
		return nil, err
	}
	if _, err := j.Choice(root.Get("owner"), "bridge", "runtime"); err != nil {
		return nil, err
	}
	if _, err := j.Choice(root.Get("previousOwner"), "absent", "bridge", "runtime", "invalid"); err != nil {
		return nil, err
	}
	for _, field := range []string{"changed", "baselineRemoved"} {
		if _, err := j.Boolean(root.Get(field)); err != nil {
			return nil, err
		}
	}
	if _, err := j.Integer(root.Get("abandonedCount"), 0, 1<<63-1); err != nil {
		return nil, err
	}

	return root, nil
}

// readDiagnostic is Read-StateEventDiagnostic for the operation's failure line of the expected class.
func readDiagnostic(operation, expectedClass, text string) (*j.Value, error) {
	if len(text) > stateEventDocumentByteCap {
		return nil, ErrInvalid
	}
	root, err := parse(text)
	if err != nil {
		return nil, err
	}
	if err := j.Fields(root, "outcomeClass", "consumptionState", "lockStage", "sourceIdentity", "generationTimestamp", "detail", "warnings"); err != nil {
		return nil, err
	}
	class, err := j.Text(root.Get("outcomeClass"))
	if err != nil {
		return nil, err
	}
	consumption, err := j.Text(root.Get("consumptionState"))
	if err != nil {
		return nil, err
	}
	reasons, known := stateEventReasons[operation][class]
	if class != expectedClass || !known || !slices.Contains([]string{"none", "notConsumed", "consumed", "unknown"}, consumption) {
		return nil, ErrInvalid
	}
	lockStage := ""
	if lock := root.Get("lockStage"); lock.Kind != j.Null {
		if lockStage, err = j.Text(lock); err != nil {
			return nil, err
		}
	}
	legalStages := []string{"consume"}
	if operation == "Publish" {
		legalStages = []string{"cycle", "consume"}
	}
	locking := class == "busy" || class == "lock"
	if locking != (lockStage != "") || lockStage != "" && !slices.Contains(legalStages, lockStage) {
		return nil, ErrInvalid
	}
	detail, err := j.Text(root.Get("detail"))
	if err != nil {
		return nil, err
	}
	reason, err := detailReason(class, reasons, detail)
	if err != nil {
		return nil, err
	}
	source, generation := root.Get("sourceIdentity"), root.Get("generationTimestamp")
	hasSource, hasGeneration := source.Kind != j.Null, generation.Kind != j.Null
	if hasSource {
		if err := sourceIdentity(source); err != nil {
			return nil, err
		}
	}
	if hasGeneration {
		if _, err := j.Utc(generation); err != nil {
			return nil, err
		}
	}
	if !consumptionLegal(operation, class, consumption, reason, hasSource, hasGeneration) || !provenanceLegal(operation, class, consumption, lockStage, hasSource, hasGeneration) {
		return nil, ErrInvalid
	}
	if err := warningArray(root.Get("warnings"), turnOperationalWarnings); err != nil {
		return nil, err
	}

	return root, nil
}

func consumptionLegal(operation, class, consumption, reason string, hasSource, hasGeneration bool) bool {
	switch consumption {
	case "notConsumed":
		return class == "outbox-write:not-consumed"
	case "consumed":
		return operation == "Publish" && (class == "delivery" || class == "protocol" && reason == "receipt-invalid")
	case "unknown":
		return class == "protocol" && reason == "attempt-result-invalid" && !hasSource && !hasGeneration
	}
	// The settlement and consumer scripts' protocol failure always carries unknown; a publisher protocol failure may
	// carry none, as a receipt failure after an unchanged or replayed result does.
	return class != "outbox-write:not-consumed" && (operation == "Publish" || class != "protocol")
}

func provenanceLegal(operation, class, consumption, lockStage string, hasSource, hasGeneration bool) bool {
	switch {
	case operation != "Publish":
		return !hasSource && !hasGeneration
	case slices.Contains([]string{"outbox", "outbox-write:not-consumed", "delivery"}, class):
		return hasSource && hasGeneration
	case class == "protocol" && consumption == "unknown":
		return true
	}

	return turnContextProvenance(class, consumption, lockStage, hasSource, hasGeneration)
}

// turnContextProvenance is Test-TurnContextDiagnosticProvenance for a diagnostic the core generated.
func turnContextProvenance(class, consumption, lockStage string, hasSource, hasGeneration bool) bool {
	switch class {
	case "config", "no-saves":
		return !hasSource && !hasGeneration
	case "source":
		return !hasGeneration
	case "stability", "dump", "digest", "refresh":
		return hasSource && !hasGeneration
	case "busy", "lock":
		if lockStage == "cycle" {
			return hasSource && !hasGeneration
		}
		return hasSource && hasGeneration
	case "freshness", "compute":
		return hasSource
	case "protocol":
		if consumption == "unknown" {
			return !hasSource && !hasGeneration
		}
		return hasSource && hasGeneration
	case "stale-target", "reset-write:not-consumed", "reset-write:consumed", "success", "delivery":
		return hasSource && hasGeneration
	}

	return false
}

// detailReason is Read-StateEventDetailReason: a detail that is exactly a reason the state-event registry adds is
// taken as given, and any other detail is parsed by the turn-context detail grammar.
func detailReason(class string, reasons []string, detail string) (string, error) {
	added := slices.Contains(stateEventAddedClasses, class)
	if slices.Contains(reasons, detail) && (added || !slices.Contains(turnContextReasons[class], detail)) {
		return detail, nil
	}
	if added {
		return "", ErrInvalid
	}
	reason, err := turnContextDetailReason(class, detail)
	if err != nil || !slices.Contains(reasons, reason) {
		return "", ErrInvalid
	}

	return reason, nil
}

// turnContextDetailReason is Read-TurnContextDetailReason: the reason, optionally followed by its atoms in canonical form.
func turnContextDetailReason(class, detail string) (string, error) {
	if utf8.RuneCountInString(detail) > detailScalarCap {
		return "", ErrInvalid
	}
	reason, suffix, separated := strings.Cut(detail, " ")
	allowed, known := turnContextReasons[class]
	if !known || !slices.Contains(allowed, reason) {
		return "", ErrInvalid
	}
	if !separated {
		return reason, nil
	}
	if !strings.HasPrefix(suffix, "[") || !strings.HasSuffix(suffix, "]") || len(suffix) < 3 {
		return "", ErrInvalid
	}
	atoms := map[string]int64{}
	for part := range strings.SplitSeq(suffix[1:len(suffix)-1], ",") {
		name, valueText, found := strings.Cut(part, "=")
		if !found || name == "" || valueText == "" || strings.Contains(valueText, "=") || !slices.Contains(detailAtomNames[reason], name) {
			return "", ErrInvalid
		}
		if _, seen := atoms[name]; seen {
			return "", ErrInvalid
		}
		value, err := strconv.ParseInt(valueText, 10, 64)
		if err != nil || strconv.FormatInt(value, 10) != valueText {
			return "", ErrInvalid
		}
		atoms[name] = value
	}
	canonical, err := turnContextDetail(reason, atoms)
	if err != nil || canonical != detail {
		return "", ErrInvalid
	}

	return reason, nil
}

// turnContextDetail is New-TurnContextDetail for a reason already known to its class.
func turnContextDetail(reason string, atoms map[string]int64) (string, error) {
	const maxInt32, minInt32 = 1<<31 - 1, -1 << 31
	var parts []string
	for _, name := range detailAtomOrder {
		value, present := atoms[name]
		if !present {
			continue
		}
		switch name {
		case "attempts":
			if value < 0 || value > maxInt32 {
				return "", ErrInvalid
			}
		case "timeoutSeconds":
			if value <= 0 || value > maxInt32 {
				return "", ErrInvalid
			}
		case "exitCode":
			if value < minInt32 || value > maxInt32 {
				return "", ErrInvalid
			}
		}
		parts = append(parts, name+"="+strconv.FormatInt(value, 10))
	}
	result := reason
	if len(parts) > 0 {
		result += " [" + strings.Join(parts, ",") + "]"
	}
	if utf8.RuneCountInString(result) > detailScalarCap {
		return "", ErrInvalid
	}

	return result, nil
}
