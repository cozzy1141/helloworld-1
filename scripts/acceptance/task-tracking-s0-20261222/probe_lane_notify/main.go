// Command probe_lane_notify is a real writer probe for the PASS_TO_PASS
// lane_notify surface. It calls the same internal/laneinbox writer used by the
// lane_notify tool (there is no standalone lane_notify CLI) and prints the
// resulting event identity as JSON.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"

	"github.com/stickland1101/bridge/internal/laneinbox"
)

func main() {
	root := flag.String("root", "", "lane inbox root (temporary directory)")
	flag.Parse()
	if *root == "" {
		fmt.Fprintln(os.Stderr, "probe_lane_notify: -root is required")
		os.Exit(2)
	}
	const lane = "lane-tt-s0-p2p"
	const ext = "ext-tt-s0-p2p"
	start, err := laneinbox.NotifyLifecycle(*root, lane, ext, "start", "TASK-TRACKING-S0-START",
		"task tracking S0 PASS_TO_PASS probe", "", "fix/task-tracking-s0-20261222", "")
	if err != nil {
		fmt.Fprintf(os.Stderr, "probe_lane_notify: start: %v\n", err)
		os.Exit(1)
	}
	done, err := laneinbox.NotifyLifecycle(*root, lane, ext, "done", "TASK-TRACKING-S0-DONE",
		"task tracking S0 PASS_TO_PASS probe", "", "fix/task-tracking-s0-20261222", "0000000")
	if err != nil {
		fmt.Fprintf(os.Stderr, "probe_lane_notify: done: %v\n", err)
		os.Exit(1)
	}
	_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
		"start_seq": start.Seq, "done_seq": done.Seq,
		"done_kind": done.Kind, "done_marker": done.Marker,
		"done_path": done.Path,
	})
}
