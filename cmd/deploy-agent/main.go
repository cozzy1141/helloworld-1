// Command deploy-agent is the production caller for
// internal/deployagent (pipeline scheme C pull-type deploy agent):
// it polls claim tickets and deploys them locally on the new server.
// Flags override DEPLOY_AGENT_* env (see deployagent.ConfigFromEnv).
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"time"

	"github.com/stickland1101/bridge/internal/deployagent"
)

func main() { os.Exit(run(os.Args[1:], os.Getenv, os.Stderr)) }

// run is main's testable body: 0 on clean once exit, 1 when a once
// run fails (e.g. broker source not wired), 2 on flag errors.
func run(args []string, getenv func(string) string, stderr io.Writer) int {
	cfg := deployagent.ConfigFromEnv(getenv)
	fs := flag.NewFlagSet("deploy-agent", flag.ContinueOnError)
	fs.SetOutput(stderr)
	once := fs.Bool("once", cfg.Once, "process claims once and exit")
	source := fs.String("source", cfg.SourceKind, "claim source: file|broker")
	claimDir := fs.String("claim-dir", cfg.ClaimDir, "file claim directory")
	receiptDir := fs.String("receipt-dir", cfg.ReceiptDir, "receipt directory")
	statePath := fs.String("state", cfg.StatePath, "deployed state file")
	gateEvents := fs.String("gate-events", cfg.GateEventsPath, "gate_events.jsonl persistent surface")
	trunk := fs.String("trunk", cfg.ExpectedTrunk, "expected claim trunk (empty accepts any, events still carry trunk)")
	disableFile := fs.String("disable-file", cfg.DisableFile, "disable switch file")
	healthzURL := fs.String("healthz-url", cfg.HealthzURL, "canary healthz URL")
	dashURL := fs.String("dash-url", cfg.DashURL, "canary dash URL")
	dashNeedle := fs.String("dash-needle", cfg.DashNeedle, "canary dash page needle")
	interval := fs.Duration("interval", cfg.Interval, "poll interval")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	cfg.SourceKind, cfg.ClaimDir, cfg.ReceiptDir = *source, *claimDir, *receiptDir
	cfg.StatePath, cfg.DisableFile = *statePath, *disableFile
	cfg.GateEventsPath, cfg.ExpectedTrunk = *gateEvents, *trunk
	cfg.HealthzURL, cfg.DashURL, cfg.DashNeedle = *healthzURL, *dashURL, *dashNeedle
	cfg.Once, cfg.Interval = *once, *interval

	agent := cfg.NewAgent()
	agent.Logf = func(format string, args ...any) {
		log.Printf(format, args...)
	}
	ctx := context.Background()
	for {
		if _, err := agent.RunOnce(ctx); err != nil {
			fmt.Fprintf(stderr, "deploy-agent: %v\n", err)
			if cfg.Once {
				return 1
			}
		}
		if cfg.Once {
			return 0
		}
		time.Sleep(cfg.Interval)
	}
}
