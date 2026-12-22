package main

// One-line keeper view of the supply watermark: per-pool relay agents plus
// open alert keys. The table, not the inbox, is authoritative.

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func dbSupply(dbPath string, jsonOut bool, maxAge time.Duration) {
	ctx := context.Background()
	if _, err := os.Stat(dbPath); err != nil {
		if jsonOut {
			_ = json.NewEncoder(os.Stdout).Encode(bridgedb.SupplySummary{})
		} else {
			fmt.Printf("supply no-db path=%s\n", dbPath)
		}
		if maxAge > 0 {
			fmt.Fprintf(os.Stderr, "bridge db supply: stale: no db at %s\n", dbPath)
			os.Exit(1)
		}
		return
	}
	store, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, ReadOnly: true, NoRegister: true})
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge db supply: %v\n", err)
		os.Exit(1)
	}
	defer store.Close()
	sum, err := store.SupplySummary(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge db supply: %v\n", err)
		os.Exit(1)
	}
	if jsonOut {
		_ = json.NewEncoder(os.Stdout).Encode(sum)
		if detail := supplyStaleDetail(sum, time.Now().UnixMilli(), maxAge); detail != "" {
			fmt.Fprintf(os.Stderr, "bridge db supply: stale: %s\n", detail)
			os.Exit(1)
		}
		return
	}
	var b strings.Builder
	b.WriteString("supply")
	if sum.ObservedAtMS > 0 {
		b.WriteString(" ts=")
		b.WriteString(time.UnixMilli(sum.ObservedAtMS).UTC().Format(time.RFC3339))
	}
	for _, p := range sum.Pools {
		fmt.Fprintf(&b, " %s=%d", p.Pool, p.RelayAgents)
	}
	fmt.Fprintf(&b, " open=%d", len(sum.OpenAlerts))
	if len(sum.OpenAlerts) > 0 {
		keys := make([]string, 0, len(sum.OpenAlerts))
		for _, a := range sum.OpenAlerts {
			keys = append(keys, a.DedupeKey)
		}
		b.WriteString(" [")
		b.WriteString(strings.Join(keys, ","))
		b.WriteString("]")
	}
	fmt.Println(b.String())
	if detail := supplyStaleDetail(sum, time.Now().UnixMilli(), maxAge); detail != "" {
		fmt.Fprintf(os.Stderr, "bridge db supply: stale: %s\n", detail)
		os.Exit(1)
	}
}

// supplyStaleDetail returns an empty string when the newest sample for every
// pool is within maxAge. maxAge<=0 means display only. A pool with no row is
// stale, never a synthetic fresh zero.
func supplyStaleDetail(sum bridgedb.SupplySummary, nowMS int64, maxAge time.Duration) string {
	if maxAge <= 0 {
		return ""
	}
	if len(sum.Pools) == 0 {
		return "no pool_watermark rows"
	}
	limit := maxAge.Milliseconds()
	for _, p := range sum.Pools {
		if p.ObservedAtMS <= 0 {
			return fmt.Sprintf("pool %s has no observation", p.Pool)
		}
		age := nowMS - p.ObservedAtMS
		if age < 0 {
			age = 0
		}
		if age > limit {
			return fmt.Sprintf("pool %s age=%s > %s", p.Pool, time.Duration(age)*time.Millisecond, maxAge)
		}
	}
	return ""
}
