package gobuild

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func build(t *testing.T) []byte {
	t.Helper()
	output := filepath.Join(t.TempDir(), "program.exe")
	if err := Build("..", output); err != nil {
		t.Fatal(err)
	}
	program, err := os.ReadFile(output)
	if err != nil {
		t.Fatal(err)
	}
	return program
}

// Each of these variables changes the bytes of a plain go build, or makes it fail.
func TestTheSettingsOfTheUserDoNotChangeTheProgram(t *testing.T) {
	expected := build(t)
	for name, value := range map[string]string{"CGO_ENABLED": "1", "GOAMD64": "v3", "GOFLAGS": "-tags=other",
		"GOEXPERIMENT": "nogreenteagc", "GOARCH": "arm64", "GOWORK": "missing.work"} {
		t.Run(name, func(t *testing.T) {
			t.Setenv(name, value)
			if !bytes.Equal(build(t), expected) {
				t.Errorf("%s=%s changed the program", name, value)
			}
		})
	}
}

func TestBuildNamesTheModuleThatFails(t *testing.T) {
	module := t.TempDir()
	if err := Build(module, filepath.Join(module, "program.exe")); err == nil || !strings.HasPrefix(err.Error(), "go build in "+module+": ") {
		t.Errorf("err = %v", err)
	}
}
