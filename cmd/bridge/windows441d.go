package main

import (
	"io"
	"os"

	"github.com/stickland1101/bridge/internal/windows441d"
)

// windows441dRun delegates to the windows441d CLI harness:
// capability|gates|validate-evidence|artifact-check, one JSON
// document on stdout, rc 0 ok / 1 invalid / 2 usage-or-unreadable.
func windows441dRun(args []string, stdout io.Writer) int {
	return windows441d.RunCLI(args, stdout)
}

// cmdWindows441d: bridge windows441d <capability|gates|validate-evidence|artifact-check> ...
func cmdWindows441d(args []string) {
	os.Exit(windows441dRun(args, os.Stdout))
}
