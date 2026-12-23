// Package gobuild compiles the programs of this repository for the commands that a person runs. The bytes depend only on
// the sources and the Go version, because the Go settings of the user do not reach the build. The runtime has its own
// build step, which uses the same settings.
package gobuild

import (
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
)

// settings are the Go settings that decide the bytes of a program.
var settings = []string{"GOENV=off", "GOTOOLCHAIN=local", "GOWORK=off", "GOFLAGS=", "GOOS=windows", "GOARCH=amd64", "GOAMD64=v1", "CGO_ENABLED=0"}

// locations are the variables of Go that only name folders.
var locations = []string{"GOROOT", "GOCACHE", "GOMODCACHE", "GOPATH", "GOTMPDIR"}

// Build compiles the main package in the folder of a module and writes the program to output.
func Build(module, output string) error {
	command := exec.Command("go", "build", "-buildvcs=false", "-trimpath", "-ldflags=-buildid=", "-o", output, ".")
	command.Dir = module
	command.Env = append(slices.DeleteFunc(os.Environ(), isSetting), settings...)
	if message, err := command.CombinedOutput(); err != nil {
		return fmt.Errorf("go build in %s: %w\n%s", module, err, message)
	}
	return nil
}

// isSetting reports whether a variable of the environment could change the bytes of a program.
func isSetting(variable string) bool {
	name, _, _ := strings.Cut(strings.ToUpper(variable), "=")
	return (strings.HasPrefix(name, "GO") || strings.HasPrefix(name, "CGO_")) && !slices.Contains(locations, name)
}
