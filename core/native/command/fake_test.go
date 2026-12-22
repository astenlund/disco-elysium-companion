package command

import (
	"os"
	"testing"
	"time"

	"companion-core/pipeline"
	"companion-core/state"
	"companion-core/stubadapter"
)

func TestMain(m *testing.M) {
	stubadapter.ServeIfAsked()
	// The game writes no save during a test, so the observations need no real distance.
	pipeline.StabilityDelay = time.Millisecond
	state.CycleWait = time.Second
	os.Exit(m.Run())
}

// fakeValidatorModule is the stub adapter's validator for the PowerShell core, which loads it into its own process.
const fakeValidatorModule = `function Assert-AdapterDigestSemantics {
    param([Parameter(Mandatory)] [object] $Document)

    $verdict = [System.Text.Json.JsonElement]::new()
    if (-not $Document.RootElement.GetProperty('extra').TryGetProperty('verdict', [ref] $verdict)) { return }
    if ($verdict.GetString() -ceq 'undecided') { throw [System.IO.IOException]::new('undecided') }
    if ($verdict.GetString() -ceq 'rejected') { throw [AdapterDigestValidationException]::new('rejected') }
}
Export-ModuleMember -Function Assert-AdapterDigestSemantics
`
