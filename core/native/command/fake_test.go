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
