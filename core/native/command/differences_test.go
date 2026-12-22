package command

import "strings"

// difference is a deliberate difference between the two cores in some steps of a scenario.
type difference struct {
	// reason says which rule the PowerShell core broke, or which mechanism is gone.
	reason string
	steps  []int
	// change turns the step of the PowerShell core into the one that the Go core must make.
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
	maintenance = "[maintenance] state extraction maintenance is active\n"
	clamped     = `find-span-warning: [{"code":"walk-max-saves-clamped","detail":null}]` + "\n"
)

func stderr(text string) func(*step) { return func(s *step) { s.Stderr = text } }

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
