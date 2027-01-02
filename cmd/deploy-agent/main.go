// Command deploy-agent is the production caller for
// internal/deployagent (pipeline scheme C pull-type deploy agent):
// it polls claim tickets and deploys them locally on the new server.
// Flags override DEPLOY_AGENT_* env (see deployagent.ConfigFromEnv).
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/stickland1101/bridge/internal/deployagent"
)

func main() {
	cfg := deployagent.ConfigFromEnv(os.Getenv)
	once := flag.Bool("once", cfg.Once, "process claims once and exit")
	source := flag.String("source", cfg.SourceKind, "claim source: file|broker")
	claimDir := flag.String("claim-dir", cfg.ClaimDir, "file claim directory")
	receiptDir := flag.String("receipt-dir", cfg.ReceiptDir, "receipt directory")
	statePath := flag.String("state", cfg.StatePath, "deployed state file")
	disableFile := flag.String("disable-file", cfg.DisableFile, "disable switch file")
	healthzURL := flag.String("healthz-url", cfg.HealthzURL, "canary healthz URL")
	dashURL := flag.String("dash-url", cfg.DashURL, "canary dash URL")
	dashNeedle := flag.String("dash-needle", cfg.DashNeedle, "canary dash page needle")
	interval := flag.Duration("interval", cfg.Interval, "poll interval")
	flag.Parse()

	cfg.SourceKind, cfg.ClaimDir, cfg.ReceiptDir = *source, *claimDir, *receiptDir
	cfg.StatePath, cfg.DisableFile = *statePath, *disableFile
	cfg.HealthzURL, cfg.DashURL, cfg.DashNeedle = *healthzURL, *dashURL, *dashNeedle
	cfg.Once, cfg.Interval = *once, *interval

	agent := cfg.NewAgent()
	agent.Logf = func(format string, args ...any) {
		log.Printf(format, args...)
	}
	ctx := context.Background()
	for {
		receipts, err := agent.RunOnce(ctx)
		if err != nil {
			fmt.Fprintf(os.Stderr, "deploy-agent: %v\n", err)
			if cfg.Once {
				os.Exit(1)
			}
		}
		_ = receipts
		if cfg.Once {
			return
		}
		time.Sleep(cfg.Interval)
	}
}
