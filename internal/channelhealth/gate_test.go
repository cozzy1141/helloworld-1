package channelhealth

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// gateTestState builds a state entry for ch with a probe timestamp at now.
func gateTestState(ch Channel, st CircuitState, class Classification, now time.Time, lookup func(string) (string, bool)) *ChannelState {
	return &ChannelState{
		ID:             ch.ID,
		State:          st,
		Classification: class,
		LastProbeAtMS:  nowMS(now),
		ConfigHash:     ChannelConfigHash(ch, lookup),
	}
}

func gateTestChannel(t *testing.T, cfg *Config, id string) Channel {
	t.Helper()
	for _, ch := range cfg.Channels {
		if ch.ID == id {
			return ch
		}
	}
	t.Fatalf("config missing channel %q", id)
	return Channel{}
}

// Fail-first: an open breaker must deny routing.
func TestGateDeniesOpenChannel(t *testing.T) {
	lookup := testLookup("gate-secret")
	cfg := testConfig("http://127.0.0.1:1")
	now := time.Now().UTC()
	ch := gateTestChannel(t, cfg, "subq")
	st := newState()
	st.Channels[ch.ID] = gateTestState(ch, CircuitOpen, ClassRateLimited, now, lookup)
	st.Channels[ch.ID].ConsecutiveFailures = 2

	allow, reason := Gate(cfg, st, ch.ID, now, lookup)
	if allow {
		t.Fatalf("open channel must be denied, reason=%q", reason)
	}
	if !strings.Contains(reason, string(CircuitOpen)) {
		t.Fatalf("reason should name the open state, got %q", reason)
	}
}

// UNKNOWN never kills: stale probe data (dead ticker) allows routing;
// only positive evidence denies. (2026-12-24 true-consume spec change.)
func TestGateDeniesStaleChannel(t *testing.T) {
	lookup := testLookup("gate-secret")
	cfg := testConfig("http://127.0.0.1:1")
	now := time.Now().UTC()
	ch := gateTestChannel(t, cfg, "subq")
	st := newState()
	st.Channels[ch.ID] = gateTestState(ch, CircuitClosed, ClassOK, now.Add(-2*time.Hour), lookup)

	allow, reason := Gate(cfg, st, ch.ID, now, lookup)
	if !allow || reason != "stale" {
		t.Fatalf("stale channel: allow=%v reason=%q, want allow/stale (UNKNOWN)", allow, reason)
	}
}

// A closed, fresh channel is the allow case.
func TestGateAllowsClosedFreshChannel(t *testing.T) {
	lookup := testLookup("gate-secret")
	cfg := testConfig("http://127.0.0.1:1")
	now := time.Now().UTC()
	ch := gateTestChannel(t, cfg, "subq")
	st := newState()
	st.Channels[ch.ID] = gateTestState(ch, CircuitClosed, ClassOK, now, lookup)

	allow, reason := Gate(cfg, st, ch.ID, now, lookup)
	if !allow {
		t.Fatalf("closed fresh channel denied: %q", reason)
	}
}

func TestGateUnknownChannelAllowed(t *testing.T) {
	cfg := testConfig("http://127.0.0.1:1")
	allow, reason := Gate(cfg, newState(), "not-a-channel", time.Now().UTC(), testLookup("k"))
	if !allow || !strings.Contains(reason, "unknown") {
		t.Fatalf("unknown channel must allow (UNKNOWN): allow=%v reason=%q", allow, reason)
	}
}

// The gate is a consumer: it must not rewrite the state file.
func TestGateDoesNotWriteState(t *testing.T) {
	lookup := testLookup("gate-secret")
	cfg := testConfig("http://127.0.0.1:1")
	now := time.Now().UTC()
	ch := gateTestChannel(t, cfg, "subq")
	st := newState()
	st.Channels[ch.ID] = gateTestState(ch, CircuitOpen, ClassRateLimited, now, lookup)
	path := filepath.Join(t.TempDir(), "channel-health.json")
	if err := SaveState(path, st); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadState(path)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = Gate(cfg, loaded, ch.ID, now, lookup)
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("Gate mutated the channel-health state file")
	}
}
