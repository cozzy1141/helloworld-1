package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"

	"github.com/stickland1101/bridge/internal/envsep"
	"github.com/stickland1101/bridge/internal/lanequeue"
)

// laneqEnqueueBatch: bridge laneq -batch-file tasks.jsonl enqueue-batch
// (empty -batch-file reads stdin). JSONL supply items
// (repo/branch/marker/task_class/priority/agent_type/working_dir/
// prompt_ref) enqueue with repo+branch derived dedup keys; per-line
// results print as JSON. Exit 1 if any line failed (batch still applied).
func laneqEnqueueBatch(batchFile, dbPath, ledgerPath string, maxDepth, maxBacktestDepth int, unifiedDB string) {
	var in io.Reader = os.Stdin
	if batchFile != "" {
		f, err := os.Open(batchFile)
		if err != nil {
			fmt.Fprintf(os.Stderr, "enqueue-batch: %v\n", err)
			os.Exit(1)
		}
		defer f.Close()
		in = f
	}
	store, err := lanequeue.Open(lanequeue.Options{
		Path: dbPath, MaxDepth: maxDepth, MaxBacktestDepth: maxBacktestDepth,
		LedgerPath: ledgerPath, EnvPolicy: envsep.PolicyFromEnv(),
		UnifiedPath: laneqUnifiedWritePath(unifiedDB), Logf: laneqLogf(false),
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge laneq: %v\n", err)
		os.Exit(1)
	}
	defer store.Close()
	res, err := store.EnqueueBatchJSONL(context.Background(), in)
	if err != nil {
		fmt.Fprintf(os.Stderr, "enqueue-batch: %v\n", err)
		os.Exit(1)
	}
	_ = json.NewEncoder(os.Stdout).Encode(res)
	if res.Failed > 0 {
		os.Exit(1)
	}
}
