package main

// Fail-first: the probe ticker must be wired into a long-running bridge
// process (dash) behind env injection, not only exist as a CLI subcommand
// nobody starts. No cron/systemd timer is involved.

import (
	"testing"
	"time"
)

func TestAcceptChannelHealthTickerEnvWiring(t *testing.T) {
	lookup := func(env map[string]string) func(string) (string, bool) {
		return func(k string) (string, bool) { v, ok := env[k]; return v, ok }
	}
	// Nothing injected: off.
	if s := channelHealthTickerSettings(lookup(map[string]string{})); s.Enabled {
		t.Fatalf("ticker must default off without injection: %+v", s)
	}
	// Config injected: on, interval inside the 5m freshness TTL.
	s := channelHealthTickerSettings(lookup(map[string]string{
		"BRIDGE_CHANNEL_HEALTH_CONFIG": "/etc/bridge/channel-health.json",
	}))
	if !s.Enabled || s.ConfigPath != "/etc/bridge/channel-health.json" {
		t.Fatalf("config injection must enable ticker: %+v", s)
	}
	if s.Interval <= 0 || s.Interval >= 5*time.Minute {
		t.Fatalf("ticker interval must be < freshness TTL 5m, got %s", s.Interval)
	}
	// Explicit opt-in + interval override; explicit off wins over config.
	s = channelHealthTickerSettings(lookup(map[string]string{
		"BRIDGE_CHANNEL_HEALTH_TICKER":          "1",
		"BRIDGE_CHANNEL_HEALTH_TICKER_INTERVAL": "90s",
	}))
	if !s.Enabled || s.Interval != 90*time.Second {
		t.Fatalf("explicit ticker opt-in: %+v", s)
	}
	s = channelHealthTickerSettings(lookup(map[string]string{
		"BRIDGE_CHANNEL_HEALTH_CONFIG": "/etc/bridge/channel-health.json",
		"BRIDGE_CHANNEL_HEALTH_TICKER": "0",
	}))
	if s.Enabled {
		t.Fatalf("explicit ticker=0 must win: %+v", s)
	}
}
