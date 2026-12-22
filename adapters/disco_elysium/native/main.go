// Command adapter is the Disco Elysium adapter of the companion core. The core starts it with one of two commands:
// digest maps a dump to a digest, and validate checks digests that arrive over stdin until stdin closes.
package main

import (
	"fmt"
	"os"
	"path/filepath"

	j "companion-core/jsondoc"
	"companion-core/validation"

	"disco-elysium-adapter/internal/mapper"
	"disco-elysium-adapter/internal/semantics"
)

func main() {
	command := ""
	if len(os.Args) > 1 {
		command = os.Args[1]
	}
	switch command {
	case "digest":
		executable, err := os.Executable()
		if err != nil {
			fail(err)
		}
		os.Exit(mapper.Run(os.Args[2:], filepath.Join(filepath.Dir(executable), "game_data"), os.Stderr))
	case "validate":
		if err := validation.Serve(os.Stdin, os.Stdout, judge); err != nil {
			fail(err)
		}
	default:
		fail(fmt.Errorf("the command must be digest or validate"))
	}
}

// judge cannot decide about bytes that are not a JSON document, because the core sends only digests that it admitted.
func judge(digest []byte) (bool, error) {
	root, err := j.Parse(digest, j.Digest)
	if err != nil {
		return false, err
	}
	return semantics.Valid(root), nil
}

func fail(err error) {
	fmt.Fprintf(os.Stderr, "adapter: %s\n", err)
	os.Exit(1)
}
