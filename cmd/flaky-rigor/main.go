// Command flaky-rigor is the production caller of internal/flakyrigor:
// count3 verdict / seeded shuffle / Sleep lint / quarantine 14d bound.
//
// Exit codes: 0 clean/stable-pass/active, 1 flaky/stable-fail/sleep-hit/
// quarantine-expired, 2 unknown/usage (never silent pass).
package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/flakyrigor"
)

func main() { os.Exit(run(os.Args[1:], os.Stdin, os.Stdout)) }

func run(args []string, stdin io.Reader, stdout io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stdout, "usage: flaky-rigor verdict|shuffle|sleep-lint|quarantine")
		return 2
	}
	switch args[0] {
	case "verdict":
		if len(args) != 2 {
			fmt.Fprintln(stdout, "unknown")
			return 2
		}
		v, rc := flakyrigor.ParseVerdict(args[1])
		fmt.Fprintln(stdout, v)
		return rc
	case "shuffle":
		fs := flag.NewFlagSet("shuffle", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		n := fs.Int("n", 0, "count")
		seed := fs.Int64("seed", 1, "seed")
		if fs.Parse(args[1:]) != nil || *n < 0 {
			return 2
		}
		parts := make([]string, 0, *n)
		for _, i := range flakyrigor.ShuffleOrder(*n, *seed) {
			parts = append(parts, strconv.Itoa(i))
		}
		fmt.Fprintln(stdout, strings.Join(parts, " "))
		return 0
	case "sleep-lint":
		src, err := io.ReadAll(stdin)
		if err != nil {
			fmt.Fprintln(stdout, "sleep-lint=unknown")
			return 2
		}
		if flakyrigor.SleepLint(string(src)) {
			fmt.Fprintln(stdout, "sleep-lint=hit")
			return 1
		}
		fmt.Fprintln(stdout, "sleep-lint=clean")
		return 0
	case "quarantine":
		fs := flag.NewFlagSet("quarantine", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		since := fs.String("since", "", "RFC3339")
		now := fs.String("now", "", "RFC3339")
		if fs.Parse(args[1:]) != nil {
			fmt.Fprintln(stdout, "quarantine=unknown")
			return 2
		}
		s, err1 := time.Parse(time.RFC3339, *since)
		t, err2 := time.Parse(time.RFC3339, *now)
		if err1 != nil || err2 != nil {
			fmt.Fprintln(stdout, "quarantine=unknown")
			return 2
		}
		if flakyrigor.QuarantineExpired(s, t) {
			fmt.Fprintln(stdout, "quarantine=expired")
			return 1
		}
		fmt.Fprintln(stdout, "quarantine=active")
		return 0
	default:
		fmt.Fprintln(stdout, "usage: flaky-rigor verdict|shuffle|sleep-lint|quarantine")
		return 2
	}
}
