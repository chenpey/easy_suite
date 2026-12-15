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
	os.Exit(app.Execute(context.Background(), os.Args[1:]))
}
