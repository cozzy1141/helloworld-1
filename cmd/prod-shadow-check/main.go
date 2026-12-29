// Command prod-shadow-check verifies a production local shadow clone
// (same digest + read-only DB snapshot + healthz JSON ok=true on the
// single-writer host) and prints a JSON report; exit 1 when not OK.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/stickland1101/bridge/internal/prodshadow"
)

func main() {
	var p prodshadow.Plan
	var takenAt string
	var timeout time.Duration
	flag.StringVar(&p.ProdDigest, "prod-digest", "", "prod image digest sha256:<hex>")
	flag.StringVar(&p.ShadowDigest, "shadow-digest", "", "shadow image digest sha256:<hex>")
	flag.StringVar(&p.ProdDBPath, "prod-db", "", "live prod DB path (shadow must not open it)")
	flag.StringVar(&p.SnapshotPath, "snapshot", "", "read-only DB snapshot path")
	flag.StringVar(&p.ExpectedSnapshotSHA256, "snapshot-sha256", "", "expected snapshot sha256 hex")
	flag.StringVar(&p.SnapshotSource, "snapshot-source", "", "snapshot provenance (host/db/method)")
	flag.StringVar(&takenAt, "snapshot-taken-at", "", "snapshot time, RFC3339")
	flag.StringVar(&p.HealthzURL, "healthz-url", "", "shadow healthz URL")
	flag.StringVar(&p.WriterHost, "writer-host", "", "single-writer (prod) host")
	flag.StringVar(&p.ShadowHost, "shadow-host", "", "shadow host (must equal writer host)")
	flag.BoolVar(&p.ReadOnly, "read-only", false, "shadow DB is mounted/opened read-only")
	flag.DurationVar(&timeout, "timeout", 15*time.Second, "healthz probe timeout")
	flag.Parse()
	if t, err := time.Parse(time.RFC3339, takenAt); err == nil {
		p.SnapshotTakenAt = t
	} else if takenAt != "" {
		fmt.Fprintf(os.Stderr, "bad -snapshot-taken-at: %v\n", err)
		os.Exit(2)
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	rep := prodshadow.Check(ctx, p, nil, time.Now())
	_ = json.NewEncoder(os.Stdout).Encode(rep)
	if !rep.OK {
		os.Exit(1)
	}
}
