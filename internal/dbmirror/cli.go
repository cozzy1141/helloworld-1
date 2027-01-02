package dbmirror

import (
	"encoding/json"
	"fmt"
	"io"
)

// RunCLI is the production caller surface: keeper tick / broker metrics
// feed one Input JSON on stdin; stdout carries the keeper one-line plus
// the persistent evidence line. Exit: 0 pass, 2 conflict, 3 unknown,
// 1 malformed input (no side effect).
func RunCLI(_ []string, stdin io.Reader, stdout io.Writer) int {
	var in Input
	if err := json.NewDecoder(stdin).Decode(&in); err != nil {
		fmt.Fprintf(stdout, "%s verdict=unknown error=malformed_input\n", EvidenceKeyword)
		return 1
	}
	r := Reconcile(in)
	fmt.Fprintln(stdout, r.KeeperLine)
	fmt.Fprintln(stdout, r.EvidenceLine)
	switch r.Verdict {
	case "pass":
		return 0
	case "conflict":
		return 2
	default:
		return 3
	}
}
