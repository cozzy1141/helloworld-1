package harnessadapter

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
)

// echoAdapter is the built-in demo adapter used by RunCLI: it
// echoes the prompt as one text event plus a done event, or
// fails before emitting when fail is set (native-failure drill).
type echoAdapter struct {
	name string
	fail bool
}

func (a echoAdapter) Name() string { return a.name }

func (a echoAdapter) Run(ctx context.Context, req Request, emit func(Event)) error {
	if a.fail {
		return errors.New(a.name + ": simulated failure")
	}
	emit(Event{Kind: KindText, Text: req.Prompt})
	emit(Event{Kind: KindDone})
	return nil
}

// RunCLI is the harnessadapter command entry: it reads the prompt
// from stdin, runs native-echo first with acp-echo as fallback
// (Selector semantics), and prints the unified event stream as
// "harnessadapter/<source> <kind>[: <text>]" lines to stdout.
// -native-fail simulates a native adapter failure so the ACP
// fallback path is exercised. Exit codes: 0 success, 1 adapter
// failure, 2 usage error (unknown flag or empty prompt).
func RunCLI(args []string, stdin io.Reader, stdout io.Writer) int {
	fs := flag.NewFlagSet("harnessadapter", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	nativeFail := fs.Bool("native-fail", false, "simulate native adapter failure")
	if err := fs.Parse(args); err != nil {
		fmt.Fprintln(stdout, "harnessadapter: usage error")
		return 2
	}
	raw, err := io.ReadAll(stdin)
	if err != nil {
		fmt.Fprintln(stdout, "harnessadapter: read stdin:", err)
		return 1
	}
	prompt := strings.TrimSpace(string(raw))
	if prompt == "" {
		fmt.Fprintln(stdout, "harnessadapter: empty prompt")
		return 2
	}
	sel := Selector{
		Native: echoAdapter{name: "native-echo", fail: *nativeFail},
		ACP:    echoAdapter{name: "acp-echo"},
	}
	_, err = sel.Run(context.Background(), Request{Prompt: prompt}, func(e Event) {
		if e.Text != "" {
			fmt.Fprintf(stdout, "harnessadapter/%s %s: %s\n", e.Source, e.Kind, e.Text)
		} else {
			fmt.Fprintf(stdout, "harnessadapter/%s %s\n", e.Source, e.Kind)
		}
	})
	if err != nil {
		fmt.Fprintln(stdout, "harnessadapter:", err)
		return 1
	}
	return 0
}
