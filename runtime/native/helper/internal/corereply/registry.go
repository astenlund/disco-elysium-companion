package corereply

// The registries below copy the core's reply grammar in core/private/StateEvents.ps1, core/private/TurnContext.ps1,
// core/private/SourceIdentity.ps1 and core/DigestDiff.psm1. The core stays their authority: the runtime's drift test
// enumerates the core's registries and fails when the corpus, and so this copy, does not cover an entry.

var saveDigestCopyReasons = []string{"work-setup-failed", "source-size-limit-exceeded", "source-vanished", "source-changed", "source-unreadable"}
var saveDigestDumpReasons = []string{"command-start-failed", "command-timeout", "command-transport-failed", "command-exit-nonzero", "promised-output-missing"}
var saveDigestDigestReasons = join(saveDigestDumpReasons, []string{"adapter-release-corrupt", "document-invalid", "adapter-validator-infrastructure-failed",
	"schema-version-mismatch", "adapter-version-mismatch", "game-mismatch", "source-domain-mismatch", "source-receipt-mismatch"})

// turnContextReasons is the 7.5 class registry that detail parsing and atom rendering read.
var turnContextReasons = map[string][]string{
	"config": {"adapter-resolution-failed", "adapter-config-invalid", "adapter-release-corrupt", "adapter-config-changed", "companion-root-invalid",
		"companion-root-too-long", "consumer-not-owner", "consumer-owner-invalid", "consumer-owner-unreadable", "consumer-outbox-pending"},
	"busy":                     {"lock-timeout"},
	"lock":                     {"lock-open-failed"},
	"stale-target":             {"target-precedes-baseline"},
	"no-saves":                 {"no-matching-saves"},
	"stability":                {"stability-exhausted"},
	"source":                   join([]string{"state-setup-failed", "save-enumeration-failed", "candidate-limit-exceeded", "candidate-metadata-failed"}, saveDigestCopyReasons),
	"dump":                     saveDigestDumpReasons,
	"digest":                   saveDigestDigestReasons,
	"refresh":                  {"current-commit-failed", "cycle-outcome-invalid"},
	"freshness":                {"target-missing", "target-unreadable", "target-invalid", "target-schema-stale", "target-adapter-stale", "target-game-mismatch", "target-domain-mismatch", "target-identity-invalid", "target-below-floor"},
	"compute":                  {"adapter-validator-infrastructure-failed", "baseline-read-failed", "diff-compatibility-failed", "diff-compute-failed", "diff-validation-failed", "payload-build-failed"},
	"reset-write:not-consumed": {"baseline-serialize-failed", "baseline-temp-write-failed", "baseline-replace-failed"},
	"reset-write:consumed":     {"cache-target-invalid", "cache-compare-failed", "cache-serialize-failed", "cache-temp-write-failed", "cache-replace-failed"},
	"protocol":                 {"attempt-result-invalid", "adapter-validator-infrastructure-failed", "envelope-serialize-failed", "envelope-invalid"},
	"emit":                     {"payload-serialize-failed", "stdout-write-failed"},
	"delivery":                 {"stdout-write-failed"},
}

var stateEventConsumerReasons = []string{"consumer-not-owner", "consumer-owner-invalid", "consumer-owner-unreadable", "consumer-outbox-pending"}
var stateEventOutboxReasons = []string{"outbox-setup-failed", "outbox-record-invalid", "outbox-apply-failed", "outbox-full", "outbox-sequence-exhausted", "outbox-write-failed"}

// stateEventReasons is each operation's class registry for its failure line.
var stateEventReasons = map[string]map[string][]string{
	"Publish": {
		"config":                    join(turnContextReasons["config"], []string{"principal-invalid", "repair-operation-invalid"}),
		"outbox":                    stateEventOutboxReasons,
		"outbox-write:not-consumed": {"record-serialize-failed", "record-temp-write-failed", "record-commit-failed"},
		"busy":                      turnContextReasons["busy"],
		"lock":                      turnContextReasons["lock"],
		"stale-target":              turnContextReasons["stale-target"],
		"no-saves":                  turnContextReasons["no-saves"],
		"stability":                 turnContextReasons["stability"],
		"source":                    turnContextReasons["source"],
		"dump":                      turnContextReasons["dump"],
		"digest":                    turnContextReasons["digest"],
		"refresh":                   turnContextReasons["refresh"],
		"freshness":                 turnContextReasons["freshness"],
		"compute":                   turnContextReasons["compute"],
		"protocol":                  join(turnContextReasons["protocol"], []string{"receipt-invalid"}),
		"delivery":                  turnContextReasons["delivery"],
	},
	"Settlement": {
		"config":     join(stateEventConsumerReasons, []string{"companion-root-invalid", "settlement-argument-invalid"}),
		"busy":       {"lock-timeout"},
		"lock":       {"lock-open-failed"},
		"compute":    {"baseline-read-failed"},
		"outbox":     stateEventOutboxReasons,
		"settlement": {"settlement-unknown", "settlement-conflict", "settlement-quarantined", "settlement-hash-mismatch", "settlement-out-of-order"},
		"protocol":   {"attempt-result-invalid"},
		"delivery":   {"stdout-write-failed"},
	},
	"Consumer": {
		"config":   {"consumer-owner-unreadable", "companion-root-invalid", "owner-argument-invalid", "release-switch-invalid", "release-decision-required", "release-pending-records"},
		"busy":     {"lock-timeout"},
		"lock":     {"lock-open-failed"},
		"compute":  {"baseline-read-failed"},
		"outbox":   stateEventOutboxReasons,
		"protocol": {"attempt-result-invalid"},
		"delivery": {"stdout-write-failed"},
	},
}

// stateEventAddedClasses are the classes that section 7.6 introduces outright; their reasons accept no atoms.
var stateEventAddedClasses = []string{"outbox", "outbox-write:not-consumed", "settlement"}

// detailAtomNames lists the atoms a reason's detail may carry.
var detailAtomNames = map[string][]string{
	"lock-timeout":             {"timeoutSeconds"},
	"command-timeout":          {"timeoutSeconds"},
	"stability-exhausted":      {"attempts"},
	"command-exit-nonzero":     {"exitCode"},
	"schema-version-mismatch":  {"expectedVersion", "actualVersion"},
	"adapter-version-mismatch": {"expectedVersion", "actualVersion"},
}

// detailAtomOrder is the order in which a canonical detail renders its atoms.
var detailAtomOrder = []string{"attempts", "timeoutSeconds", "exitCode", "expectedVersion", "actualVersion"}

// turnOperationalWarnings is the TurnOperational warning profile, the only one a diagnostic carries.
var turnOperationalWarnings = []string{"pipeline-cleanup-degraded", "pipeline-reaper-discovery-limit-exceeded"}

// receiptWarnings is the TurnOperational profile followed by the StateEventReceipt profile.
var receiptWarnings = join(turnOperationalWarnings, []string{"consume-cache-fallback", "outbox-apply-deferred", "outbox-ledger-rebuilt", "outbox-quarantine-deferred"})

var recordKinds = []string{"consumed", "snapshot", "resync"}

// The value sets the reply readers admit.
var receiptOutcomes = []string{"committed", "unchanged", "replayed"}
var settlementOutcomes = []string{"settled", "already-settled"}
var consumerOwners = []string{"bridge", "runtime"}
var consumerPreviousOwners = join([]string{"absent"}, consumerOwners, []string{"invalid"})
var consumptionStates = []string{"none", "notConsumed", "consumed", "unknown"}

// stateEventLockStages lists the lock stages each operation's busy or lock failure may name.
var stateEventLockStages = map[string][]string{
	"Publish":    {"cycle", "consume"},
	"Settlement": {"consume"},
	"Consumer":   {"consume"},
}

// reaperWarningDetails are the roots a pipeline-reaper-discovery-limit-exceeded warning may name.
var reaperWarningDetails = []string{"tmp", "state"}

const (
	coreSchemaVersion         = 2
	stateEventDocumentByteCap = 4096
	detailScalarCap           = 512
	streamByteCap             = 65536
)

func join(lists ...[]string) []string {
	var out []string
	for _, list := range lists {
		out = append(out, list...)
	}
	return out
}
