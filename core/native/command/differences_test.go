package command

import (
	"strings"

	"companion-core/warnings"
)

// difference is a deliberate difference between the two cores in some steps of a scenario.
type difference struct {
	// reason says which rule the PowerShell core broke, or which mechanism is gone.
	reason string
	steps  []int
	// change turns the step of the PowerShell core into the one that the Go core must make. It is nil if the recording says
	// nothing about the present behavior, so that another test, which the reason names, has to cover it.
	change func(*step)
}

// deliberate lists the differences of each scenario.
var deliberate = map[string][]difference{
	"turn-configuration-changes": {{
		reason: "The last check now runs in the process that consumed the change, so it can name the save and the digest.",
		steps:  []int{0},
		change: func(s *step) {
			s.Stderr = strings.Replace(s.Stderr, `"sourceIdentity":null,"generationTimestamp":null`,
				`"sourceIdentity":{"domainId":"<domain>","saveFile":"s-a.zip","savedAt":"2020-01-01T10:00:00.0012345Z"},"generationTimestamp":"2020-02-01T00:00:00.0000000Z"`, 1)
		},
	}},
	"save-globs": {{
		reason: "The design ignores letter case in a save glob, so these globs match more saves. TestASaveGlobIgnoresLetterCase covers them.",
		steps:  []int{2, 3, 4, 5, 6, 12, 13},
	}},
	"turn-ownership":       {missingCurrent(1)},
	"turn-damaged-current": {missingCurrent(1, 11, 15, 18), staleCurrent(3, 5, 7, 9)},
	"diff":                 {missingCurrent(0), staleCurrent(11), noteOfReset(warnings.BaselineAbsent, 2), absentRoot(13, "get-diff: [config] companion-root-invalid\n")},
	"consumer":             {absentRoot(5, refusedRoot)},
	"publish-arguments":    {absentRoot(8, refusedRoot)},
	"turn-root": {{
		reason: "The design calls an unusable root a configuration error in every command. The PowerShell core reported a fault of the program.",
		steps:  []int{0, 1},
		change: stderr(refusedTurnRoot),
	}},
	"turn-damaged-baseline": {
		noteOfReset(warnings.BaselineInvalid, 1, 3, 5),
		noteOfReset(warnings.BaselineAbsent, 9),
		{
			reason: "The design lets a peek compare only with a baseline that a consuming read would accept. The PowerShell core compared with any.",
			steps:  []int{3, 5},
			change: func(s *step) { s.Stdout = reset(s.Stdout) },
		},
		{
			reason: "Without an answer of the validator nobody knows whether the baseline is usable. The PowerShell core did not ask during a peek.",
			steps:  []int{7},
			change: func(s *step) {
				s.Exit, s.Stdout, s.Stderr = 1, "", "get-diff: [compute] adapter-validator-infrastructure-failed\n"
			},
		},
	},
	"maintenance": {{
		reason: "The PowerShell entry point ran a second process and could not read its maintenance line. One process prints the line itself.",
		steps:  []int{0, 6, 7},
		change: stderr(maintenance),
	}},
	"update": {{
		reason: "The design prints the warnings of a failed cycle before its failure. The PowerShell core dropped them.",
		steps:  []int{8, 9},
		change: func(s *step) { s.Stderr = "[warning] pipeline-baseline-absent\n" + s.Stderr },
	}},
	"update-refusals": {
		updateRefusal(0, maintenance),
		updateRefusal(1, "[lock] lock-open-failed\n"),
		updateRefusal(2, "[source] state-setup-failed\n"),
	},
	"walk-failures": {
		walkFailure(1, "find-span: [copy]\n"),
		walkFailure(2, "find-span: [dump]\n"+clamped),
		walkFailure(3, "find-span: [digest]\n"+clamped),
		walkFailure(4, "find-span: [digest]\n"+clamped),
		walkFailure(5, "find-span: [digest]\n"+clamped),
	},
}

const (
	maintenance     = "[maintenance] state extraction maintenance is active\n"
	refusedRoot     = "[state-event:" + rootDiagnostic
	refusedTurnRoot = "[turn-context:" + rootDiagnostic
	rootDiagnostic  = `config] {"outcomeClass":"config","consumptionState":"none","lockStage":null,"sourceIdentity":null,"generationTimestamp":null,` +
		`"detail":"companion-root-invalid","warnings":[]}` + "\n"
	clamped = `find-span-warning: [{"code":"walk-max-saves-clamped","detail":null}]` + "\n"
)

// policyIDs maps the recorded identifiers of the walk policy to the present ones. The identifier has another tag since a skill
// that only one digest has stopped counting as an unrepresented change.
var policyIDs = strings.NewReplacer(
	"fc0e67a782df5b37b282269c4e135a405346584533b7e7fde6f31353e10b0336", "6d9b28cfccc0da5266cf9b4d62e386111236d288a97c891cf5d16ad954eb1ee8",
	"d78e4be73a9b5ecc2556f041bc5a4bd0b11f439ba05174d213ceaaf4aa1840a1", "d5e033a5c6f46ae01c3e436884e4091e027191df22a29be34d36625bce03d59b",
)

func stderr(text string) func(*step) { return func(s *step) { s.Stderr = text } }

const remedy = "The design names the update as the remedy for every current digest that a diff cannot use. The PowerShell core named a script that is gone, or only a reason."

func missingCurrent(steps ...int) difference {
	return difference{reason: remedy, steps: steps, change: stderr("get-diff: [missing-current] run companion-core update\n")}
}

func staleCurrent(steps ...int) difference {
	return difference{reason: remedy, steps: steps, change: stderr("get-diff: [stale-current] run companion-core update\n")}
}

func noteOfReset(code string, steps ...int) difference {
	return difference{
		reason: "The design asks for a note when a peek has no usable baseline. The PowerShell core printed none.",
		steps:  steps,
		change: stderr("get-diff: warning: " + code + "\n"),
	}
}

// reset returns the diff without a baseline for the target of another diff.
func reset(diff string) string {
	from, to := strings.Index(diff, `"currentGeneratedAt"`), strings.Index(diff, `"sessionChange"`)
	return `{"schemaVersion":2,"adapterVersion":2,"game":"stubgame","hasChanges":false,"hasUnrepresentedChanges":false,"baselineGeneratedAt":null,` + diff[from:to] +
		`"sessionChange":null,"objectives":{"added":[],"removed":[],"statusChanged":[]},"character":{"levelDelta":0,"xpDelta":0,"moneyDelta":0,"skillChanges":[]},` +
		`"inventory":{"gained":[],"lost":[],"equippedChanged":false},"extraChanges":[]}`
}

func absentRoot(index int, text string) difference {
	return difference{
		reason: "The design calls a root that does not exist a configuration error. The PowerShell core took it for a root under maintenance.",
		steps:  []int{index},
		change: stderr(text),
	}
}

func updateRefusal(index int, text string) difference {
	return difference{
		reason: "The design names the cause. The PowerShell script reported every failure before its cycle as a failed search for saves.",
		steps:  []int{index},
		change: stderr(text),
	}
}

func walkFailure(index int, text string) difference {
	return difference{
		reason: "The design names the class first and the warnings last. The PowerShell script lost the class and printed a host error.",
		steps:  []int{index},
		change: stderr(text),
	}
}
