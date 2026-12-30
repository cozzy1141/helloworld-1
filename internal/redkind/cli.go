package redkind

import (
	"flag"
	"fmt"
	"io"
)

// RunCLI is the production caller entry: reads test output from stdin,
// classifies it, prints one machine line for keeper freeze gate / true-row probe.
// Exit: 0 freezable assertion, 1 classified not freezable, 2 unknown/bad args.
func RunCLI(args []string, stdin io.Reader, stdout io.Writer) int {
	fs := flag.NewFlagSet("redkind", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	rc := fs.Int("rc", 1, "exit code of the red test run")
	if err := fs.Parse(args); err != nil {
		fmt.Fprintln(stdout, "redkind kind=unknown freezable=false reason=bad-args")
		return 2
	}
	out, _ := io.ReadAll(stdin)
	r := Classify(string(out), *rc)
	fmt.Fprintf(stdout, "redkind kind=%s freezable=%v reason=%q\n", r.Kind, r.Freezable, r.Reason)
	switch {
	case r.Freezable:
		return 0
	case r.Kind == "unknown":
		return 2
	default:
		return 1
	}
}
