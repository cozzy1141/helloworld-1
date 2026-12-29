// Command relaygate judges Windows relay G0-G6 evidence JSON (file argument
// or stdin), prints the report JSON, and exits 0 only when all gates pass.
// It never enables the executor; enable_allowed additionally requires the
// explicit user_authorized_enable evidence field.
package main

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/stickland1101/bridge/internal/relaygate"
)

func main() {
	in := os.Stdin
	if len(os.Args) > 2 {
		fmt.Fprintln(os.Stderr, "usage: relaygate [evidence.json]")
		os.Exit(64)
	}
	if len(os.Args) == 2 {
		f, err := os.Open(os.Args[1])
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(66)
		}
		defer f.Close()
		in = f
	}
	ev, err := relaygate.DecodeEvidence(in)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(65)
	}
	report := relaygate.Evaluate(ev)
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(report); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(70)
	}
	if !report.AllPass {
		os.Exit(2)
	}
}
