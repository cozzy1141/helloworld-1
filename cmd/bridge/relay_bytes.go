package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sort"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/relaybytes"
	"github.com/stickland1101/bridge/internal/relayctl"
)

type relayBytesOutput struct {
	OK        bool                     `json:"ok"`
	DBPath    string                   `json:"db_path"`
	MissingDB bool                     `json:"missing_db"`
	SinceMS   int64                    `json:"since_ms,omitempty"`
	Pools     []relaybytes.PoolSummary `json:"pools"`
	Reconcile *relaybytes.Report       `json:"reconcile,omitempty"`
	LiveError string                   `json:"live_error,omitempty"`
}

func dbRelayBytes(dbPath, statusPath string, sinceMS int64, doReconcile, jsonOut bool) int {
	out := relayBytesOutput{OK: true, DBPath: dbPath, SinceMS: sinceMS, Pools: []relaybytes.PoolSummary{}}
	var metrics []bridgedb.RelayWireMetric
	if _, err := os.Stat(dbPath); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			fmt.Fprintf(os.Stderr, "bridge db relay-bytes: %v\n", err)
			return 1
		}
		out.MissingDB = true
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		store, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, Role: "db-cli", ReadOnly: true, NoRegister: true})
		if err != nil {
			fmt.Fprintf(os.Stderr, "bridge db relay-bytes: %v\n", err)
			return 1
		}
		defer store.Close()
		if h := store.Health(ctx); h.Status == "degraded" {
			fmt.Fprintf(os.Stderr, "bridge db relay-bytes: degraded: %s\n", h.DegradedReason)
			return 1
		}
		if metrics, err = store.RelayWireMetrics(ctx, sinceMS); err != nil {
			fmt.Fprintf(os.Stderr, "bridge db relay-bytes: %v\n", err)
			return 1
		}
	}
	out.Pools = relaybytes.Summarize(metrics)
	if doReconcile {
		st, err := relayctl.LoadStatus(statusPath)
		if err != nil {
			out.LiveError = err.Error()
			out.OK = false
		} else {
			rep := relaybytes.Reconcile(relaybytes.FromStatus(st), metrics)
			out.Reconcile = &rep
			out.OK = rep.OK
		}
	}
	if jsonOut {
		writeJSON(os.Stdout, out)
	} else {
		if out.MissingDB {
			fmt.Printf("db: %s (missing: empty state, nothing created)\n", dbPath)
		} else {
			fmt.Printf("db: %s since=%d\n", dbPath, sinceMS)
		}
		for _, p := range out.Pools {
			faces := make([]string, 0, len(p.Faces))
			for f := range p.Faces {
				faces = append(faces, f)
			}
			sort.Strings(faces)
			fmt.Printf("pool %s groups=%d observed_at=%d", p.Pool, p.Groups, p.ObservedAtMS)
			for _, f := range faces {
				fmt.Printf(" %s=%d", f, p.Faces[f])
			}
			fmt.Println()
		}
		if out.Reconcile != nil {
			r := out.Reconcile
			state := "FAIL"
			if r.OK {
				state = "PASS"
			}
			fmt.Printf("reconcile %s checked=%d match=%d mismatch=%d missing_stored=%d missing_live=%d reset=%d unknown_pool=%d\n",
				state, r.Checked, r.Match, r.Mismatch, r.MissingStored, r.MissingLive, r.Reset, r.UnknownPool)
			for _, e := range r.Entries {
				if e.Status == relaybytes.Match {
					continue
				}
				fmt.Printf("  %s pool=%s group=%s face=%s live=%d stored=%d live_epoch=%s stored_epoch=%s\n",
					e.Status, e.Pool, e.Group, e.Face, e.Live, e.Stored, e.LiveEpoch, e.StoredEpoch)
			}
		}
		if out.LiveError != "" {
			fmt.Printf("live: %s\n", out.LiveError)
		}
	}
	if doReconcile && !out.OK {
		return 1
	}
	return 0
}
