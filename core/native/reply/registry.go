package reply

import (
	"math"
	"slices"
)

// Operation is a command whose replies follow the diagnostic protocol.
type Operation string

// The operations. The last three keep the names that the runtime sends.
const (
	Turn       Operation = "Turn"
	Publish    Operation = "Publish"
	Settlement Operation = "Settlement"
	Consumer   Operation = "Consumer"
)

var (
	copyReasons   = []string{"work-setup-failed", "source-size-limit-exceeded", "source-vanished", "source-changed", "source-unreadable"}
	dumpReasons   = []string{"command-start-failed", "command-timeout", "command-transport-failed", "command-exit-nonzero", "promised-output-missing"}
	digestReasons = slices.Concat(dumpReasons, []string{"adapter-release-corrupt", "document-invalid", ValidatorFailed,
		"schema-version-mismatch", "adapter-version-mismatch", "game-mismatch", "source-domain-mismatch", "source-receipt-mismatch"})
	consumerReasons = []string{"consumer-not-owner", "consumer-owner-invalid", "consumer-owner-unreadable", "consumer-outbox-pending"}
	outboxReasons   = []string{"outbox-setup-failed", "outbox-record-invalid", "outbox-apply-failed", "outbox-full", "outbox-sequence-exhausted", "outbox-write-failed"}
)

// turnReasons lists the reasons of each class of the turn command.
var turnReasons = map[string][]string{
	Config: slices.Concat([]string{"adapter-resolution-failed", "adapter-config-invalid", "adapter-release-corrupt", "adapter-config-changed", "companion-root-invalid",
		"companion-root-too-long"}, consumerReasons),
	Busy:             {LockTimeout},
	Lock:             {LockOpenFailed},
	StaleTarget:      {"target-precedes-baseline"},
	NoSaves:          {"no-matching-saves"},
	Stability:        {"stability-exhausted"},
	Source:           slices.Concat([]string{"state-setup-failed", "save-enumeration-failed", "candidate-limit-exceeded", "candidate-metadata-failed"}, copyReasons),
	"dump":           dumpReasons,
	"digest":         digestReasons,
	Refresh:          {"current-commit-failed", "cycle-outcome-invalid"},
	Freshness:        {"target-missing", "target-unreadable", "target-invalid", "target-schema-stale", "target-adapter-stale", "target-game-mismatch", "target-domain-mismatch", "target-identity-invalid", "target-below-floor"},
	Compute:          {ValidatorFailed, "baseline-read-failed", "diff-compatibility-failed", "diff-compute-failed", "diff-validation-failed", "payload-build-failed"},
	ResetNotConsumed: {"baseline-serialize-failed", "baseline-temp-write-failed", "baseline-replace-failed"},
	ResetConsumed:    {"cache-target-invalid", "cache-compare-failed", "cache-serialize-failed", "cache-temp-write-failed", "cache-replace-failed"},
	Protocol:         {ResultInvalid, ValidatorFailed, "envelope-serialize-failed", "envelope-invalid"},
	Delivery:         {StdoutFailed},
}

// reasonsOf lists the reasons that the failure line of each operation may give, by class.
var reasonsOf = map[Operation]map[string][]string{
	Turn: turnReasons,
	Publish: {
		Config:            slices.Concat(turnReasons[Config], []string{"principal-invalid", "repair-operation-invalid"}),
		Outbox:            outboxReasons,
		OutboxNotConsumed: {"record-serialize-failed", "record-temp-write-failed", "record-commit-failed"},
		Busy:              turnReasons[Busy],
		Lock:              turnReasons[Lock],
		StaleTarget:       turnReasons[StaleTarget],
		NoSaves:           turnReasons[NoSaves],
		Stability:         turnReasons[Stability],
		Source:            turnReasons[Source],
		"dump":            turnReasons["dump"],
		"digest":          turnReasons["digest"],
		Refresh:           turnReasons[Refresh],
		Freshness:         turnReasons[Freshness],
		Compute:           turnReasons[Compute],
		Protocol:          slices.Concat(turnReasons[Protocol], []string{"receipt-invalid"}),
		Delivery:          turnReasons[Delivery],
	},
	Settlement: {
		Config:          slices.Concat(consumerReasons, []string{"companion-root-invalid", "settlement-argument-invalid"}),
		Busy:            {LockTimeout},
		Lock:            {LockOpenFailed},
		Compute:         {"baseline-read-failed"},
		Outbox:          outboxReasons,
		SettlementClass: {"settlement-unknown", "settlement-conflict", "settlement-quarantined", "settlement-hash-mismatch", "settlement-out-of-order"},
		Protocol:        {ResultInvalid},
		Delivery:        {StdoutFailed},
	},
	Consumer: {
		Config:   {"consumer-owner-unreadable", "companion-root-invalid", "owner-argument-invalid", "release-switch-invalid", "release-decision-required", "release-pending-records"},
		Busy:     {LockTimeout},
		Lock:     {LockOpenFailed},
		Compute:  {"baseline-read-failed"},
		Outbox:   outboxReasons,
		Protocol: {ResultInvalid},
		Delivery: {StdoutFailed},
	},
}

// atomNames lists the numbers that the detail of a reason may carry.
var atomNames = map[string][]string{
	LockTimeout:                {"timeoutSeconds"},
	"command-timeout":          {"timeoutSeconds"},
	"stability-exhausted":      {"attempts"},
	"command-exit-nonzero":     {"exitCode"},
	"schema-version-mismatch":  {"expectedVersion", "actualVersion"},
	"adapter-version-mismatch": {"expectedVersion", "actualVersion"},
}

// atomOrder is the order of the numbers in a detail.
var atomOrder = []string{"attempts", "timeoutSeconds", "exitCode", "expectedVersion", "actualVersion"}

// atomBounds holds the smallest and the largest value of each number.
var atomBounds = map[string][2]int64{
	"attempts":        {0, math.MaxInt32},
	"timeoutSeconds":  {1, math.MaxInt32},
	"exitCode":        {math.MinInt32, math.MaxInt32},
	"expectedVersion": {math.MinInt64, math.MaxInt64},
	"actualVersion":   {math.MinInt64, math.MaxInt64},
}

// The results that the commands report.
const (
	Committed      = "committed"
	Unchanged      = "unchanged"
	Replayed       = "replayed"
	Settled        = "settled"
	AlreadySettled = "already-settled"
	OwnerBridge    = "bridge"
	OwnerRuntime   = "runtime"
	OwnerAbsent    = "absent"
	OwnerInvalid   = "invalid"
)

var (
	receiptOutcomes    = []string{Committed, Unchanged, Replayed}
	settlementOutcomes = []string{Settled, AlreadySettled}
	owners             = []string{OwnerBridge, OwnerRuntime}
	previousOwners     = []string{OwnerAbsent, OwnerBridge, OwnerRuntime, OwnerInvalid}
	consumptionStates  = []string{None, NotConsumed, Consumed, Unknown}
)

// lockStages lists the locks that a failure of each operation may name.
var lockStages = map[Operation][]string{
	Turn:       {CycleStage, ConsumeStage},
	Publish:    {CycleStage, ConsumeStage},
	Settlement: {ConsumeStage},
	Consumer:   {ConsumeStage},
}

const (
	documentByteCap = 4096
	detailScalarCap = 512
	streamByteCap   = 65536
)
