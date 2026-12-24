package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/channelhealth"
)

// cmdChannelHealthTicker is the probe ticker writer: it persists each ProbeAll
// pass into the unified DB for keeper shadow consumption. It never dispatches
// tasks or changes channel/queue state beyond the existing breaker state file.
func cmdChannelHealthTicker(args []string) {
	fs := flag.NewFlagSet("channel-health ticker", flag.ContinueOnError)
	configPath := fs.String("config", "", "channel-health config JSON")
	statePath := fs.String("state", "", "state file path override")
	dbPath := fs.String("db", "", "unified DB path (default bridge.db)")
	inboxRoot := fs.String("inbox-root", "", "inbox root override (state transitions)")
	laneID := fs.String("lane-id", "", "lane id override (state transitions)")
	timeout := fs.Duration("timeout", 0, "per-request probe timeout override")
	interval := fs.Duration("interval", time.Minute, "wait between probe ticks")
	ticks := fs.Int("ticks", 0, "stop after N ticks (0=until signal)")
	tickID := fs.String("tick-id", "", "base tick id (suffixed per tick)")
	branch := fs.String("branch", "", "branch recorded in transition events")
	commit := fs.String("commit", "", "commit recorded in transition events")
	trace := fs.String("trace", "", "trace id recorded in transition events")
	jsonOut := fs.Bool("json", false, "output ticks as JSON")
	if err := fs.Parse(args); err != nil {
		os.Exit(2)
	}
	cfg := channelHealthLoad(*jsonOut, channelHealthConfigPath(*configPath))
	if strings.TrimSpace(*statePath) != "" {
		cfg.StatePath = strings.TrimSpace(*statePath)
	}
	if strings.TrimSpace(*inboxRoot) != "" {
		cfg.InboxRoot = strings.TrimSpace(*inboxRoot)
	}
	if strings.TrimSpace(*laneID) != "" {
		cfg.LaneID = strings.TrimSpace(*laneID)
	}
	path := strings.TrimSpace(*dbPath)
	if path == "" {
		path = bridgedb.DefaultPath()
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	store, err := bridgedb.Open(ctx, bridgedb.Options{
		Path:              path,
		Role:              "channel-health-ticker",
		WriterLockTimeout: 5 * time.Second,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "channel-health ticker: open db: %v\n", err)
		os.Exit(1)
	}
	defer store.Close()
	got, err := channelhealth.RunProbeTicker(ctx, cfg, cfg.EffectiveStatePath(), store, channelhealth.TickerOptions{
		Interval: *interval,
		Ticks:    *ticks,
		TickID:   *tickID,
		Probe: channelhealth.ProbeOptions{
			Timeout:   *timeout,
			InboxRoot: cfg.InboxRoot,
			LaneID:    cfg.LaneID,
			Branch:    *branch,
			Commit:    *commit,
			Trace:     *trace,
		},
	})
	if *jsonOut {
		writeChannelHealthJSON(os.Stdout, got)
	} else {
		for _, tick := range got {
			fmt.Printf("tick=%s finished_at_ms=%d mode=%s results=%d\n",
				tick.TickID, tick.FinishedAtMS, tick.Mode, len(tick.Results))
		}
	}
	if err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

// channelHealthTickerConfig is the env-injected in-process probe ticker
// wiring for long-running bridge processes (dash). The ticker used to exist
// only as the `channel-health-ticker` CLI subcommand that nothing started,
// so probe state never refreshed in production. It now runs inside dash
// when injected — no cron/systemd timer involved (timers are paused by
// user order; new function integrates into bridge first).
//
// Enable rules: BRIDGE_CHANNEL_HEALTH_TICKER=0 forces off; =1 forces on;
// otherwise injecting BRIDGE_CHANNEL_HEALTH_CONFIG turns it on. Interval
// defaults to 2m, inside the 5m freshness TTL.
type channelHealthTickerConfig struct {
	Enabled    bool
	ConfigPath string
	Interval   time.Duration
}

func channelHealthTickerSettings(lookup func(string) (string, bool)) channelHealthTickerConfig {
	if lookup == nil {
		lookup = os.LookupEnv
	}
	get := func(k string) string {
		v, _ := lookup(k)
		return strings.TrimSpace(v)
	}
	cfg := channelHealthTickerConfig{
		ConfigPath: get("BRIDGE_CHANNEL_HEALTH_CONFIG"),
		Interval:   2 * time.Minute,
	}
	if v := get("BRIDGE_CHANNEL_HEALTH_TICKER_INTERVAL"); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			cfg.Interval = d
		}
	}
	switch strings.ToLower(get("BRIDGE_CHANNEL_HEALTH_TICKER")) {
	case "0", "false", "off", "no":
		cfg.Enabled = false
	case "1", "true", "on", "yes":
		cfg.Enabled = true
	default:
		cfg.Enabled = cfg.ConfigPath != ""
	}
	return cfg
}

// startChannelHealthTicker launches the probe ticker goroutine when env
// injection enables it. It returns whether it started. Failures are logged
// and never fatal to the host process; each tick still writes breaker state
// plus channel_probe_ticks/results true rows via RunProbeTicker.
func startChannelHealthTicker(ctx context.Context, dbPath string) bool {
	settings := channelHealthTickerSettings(os.LookupEnv)
	if !settings.Enabled {
		return false
	}
	cfg, warnings, err := channelhealth.LoadConfig(settings.ConfigPath)
	for _, w := range warnings {
		fmt.Fprintf(os.Stderr, "channel-health ticker: %s\n", w)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "channel-health ticker: load config: %v (ticker not started)\n", err)
		return false
	}
	path := strings.TrimSpace(dbPath)
	if path == "" {
		path = bridgedb.DefaultPath()
	}
	go func() {
		store, err := bridgedb.Open(ctx, bridgedb.Options{
			Path:              path,
			Role:              "channel-health-ticker",
			WriterLockTimeout: 5 * time.Second,
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "channel-health ticker: open db: %v\n", err)
			return
		}
		defer store.Close()
		fmt.Printf("channel-health ticker: 已启动 interval=%s state=%s\n", settings.Interval, cfg.EffectiveStatePath())
		if _, err := channelhealth.RunProbeTicker(ctx, cfg, cfg.EffectiveStatePath(), store, channelhealth.TickerOptions{
			Interval: settings.Interval,
			Probe:    channelhealth.ProbeOptions{InboxRoot: cfg.InboxRoot, LaneID: cfg.LaneID},
		}); err != nil && !errors.Is(err, context.Canceled) {
			fmt.Fprintf(os.Stderr, "channel-health ticker: %v\n", err)
		}
	}()
	return true
}
