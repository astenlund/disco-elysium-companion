// Command companion-core keeps the state of a playthrough: it turns saves into digests and hands the changes between them
// to the route that consumes them.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"

	"companion-core/command"
	"companion-core/installation"
)

func main() {
	root, err := installation.Verify()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	code := command.Run(ctx, os.Args[1:], root, os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}
