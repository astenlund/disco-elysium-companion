// Command program is the stub adapter as an executable of its own, for tests of the runtime.
package main

import (
	"fmt"
	"os"

	"companion-core/stubadapter"
)

func main() {
	stubadapter.ServeIfAsked()
	fmt.Fprintln(os.Stderr, "the stub adapter has no such command")
	os.Exit(2)
}
