// Command install builds the state core from source and puts it where the checkout expects it. It is for a person who
// uses the core without the runtime, which builds the core itself. Run it from the core's module folder:
//
//	go run -C core/native ./install
package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"companion-core/gobuild"
	"companion-core/installation"
)

var errOtherBytes = errors.New("the program does not match " + installation.ManifestFile +
	", so it would refuse to run: use the Go version that README.md names and an unmodified checkout")

func main() {
	module, err := os.Getwd()
	if err == nil {
		err = install(filepath.Dir(filepath.Dir(module)))
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "install: %s\n", err)
		os.Exit(1)
	}
}

// install builds the core of a checkout and checks that the checkout accepts it.
func install(root string) error {
	program := filepath.Join(root, "core", "companion-core.exe")
	if err := gobuild.Build(filepath.Join(root, "core", "native"), program); err != nil {
		return err
	}
	if !installation.Pinned(program, root) {
		return errOtherBytes
	}
	fmt.Println("installed " + program)
	return nil
}
