// Command gsync backs up local directories to Google Drive. The local side is
// only ever read; every cloud deletion moves files into the Drive trash.
package main

import (
	"context"
	"fmt"
	"os"

	"github.com/chenpey/easy_suite/easygsync/internal/cli"
)

func main() {
	app, err := cli.NewDefaultApp()
	if err != nil {
		fmt.Fprintln(os.Stderr, "gsync:", err)
		os.Exit(1)
	}
	code := app.Execute(context.Background(), os.Args[1:])
	// os.Exit skips deferred calls, so release App resources explicitly first.
	_ = app.Close()
	os.Exit(code)
}
