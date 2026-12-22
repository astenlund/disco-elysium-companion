package core_test

import (
	"os/exec"
	"strings"
	"testing"
)

const modulePath = "companion-core"

// TestTheCoreDependsOnNoOtherModule keeps the core usable for every game: an adapter may import the core, and the core
// reaches an adapter only through the adapter's configuration and commands.
func TestTheCoreDependsOnNoOtherModule(t *testing.T) {
	command := exec.Command("go", "list", "-deps", "-test", "-f", "{{if not .Standard}}{{.ImportPath}}{{end}}", "./...")
	output, err := command.Output()
	if err != nil {
		t.Fatalf("go list failed: %v", err)
	}
	packages := strings.Fields(string(output))
	if len(packages) == 0 {
		t.Fatal("go list named no package")
	}
	for _, name := range packages {
		// A package that go list compiled for a test carries that test's name in brackets.
		name = strings.TrimSuffix(strings.TrimPrefix(name, "["), "]")
		if name != modulePath && !strings.HasPrefix(name, modulePath+"/") && !strings.HasPrefix(name, modulePath+".") && !strings.HasPrefix(name, modulePath+"_test") {
			t.Errorf("the core depends on %s", name)
		}
	}
}
