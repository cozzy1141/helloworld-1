package channelhealth

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func openTickerTestDB(t *testing.T, path string) *bridgedb.Store {
	t.Helper()
	store, err := bridgedb.Open(context.Background(), bridgedb.Options{Path: path, Role: "test", NoRegister: true})
	if err != nil {
		t.Fatalf("open test db: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func tickProbeOptions(now time.Time, secret, inbox string) ProbeOptions {
	return ProbeOptions{
		Now:       func() time.Time { return now },
		Lookup:    testLookup(secret),
		Timeout:   time.Second,
		InboxRoot: inbox,
		LaneID:    "channel-health-ticker-test",
	}
}

func tickResultRow(t *testing.T, store *bridgedb.Store, tickID, channel string) (classification, state string, failures int) {
	t.Helper()
	err := store.SQL().QueryRowContext(context.Background(),
		`SELECT classification,state,consecutive_failures FROM channel_probe_results WHERE tick_id=? AND channel_id=?`,
		tickID, channel).Scan(&classification, &state, &failures)
	if err != nil {
		t.Fatalf("query probe result tick=%s channel=%s: %v", tickID, channel, err)
	}
	return classification, state, failures
}

func newPaymentRequiredUpstream(t *testing.T) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusPaymentRequired)
		_, _ = io.WriteString(w, `{"error":{"code":"PAYMENT_REQUIRED"}}`)
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

// Fail-first fixture: 401/402 auth failures transfer after ONE confirmation.
func TestProbeTickFailFirst401And402SingleConfirmation(t *testing.T) {
	const secret = "TICKER_SECRET_401"
	now := time.Date(2026, 12, 23, 1, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	store := openTickerTestDB(t, filepath.Join(dir, "bridge.db"))
	inbox := filepath.Join(dir, "inbox")

	up := newFakeUpstream(t, secret)
	up.setMode("auth")
	cfg := v2SingleConfig(up.baseURL("auth"))
	statePath := filepath.Join(dir, "state-401.json")
	rep, tick, err := RunProbeTick(context.Background(), cfg, statePath, store, TickerOptions{
		TickID: "tick-401",
		Probe:  tickProbeOptions(now, secret, inbox),
	})
	if err != nil {
		t.Fatalf("401 tick: %v", err)
	}
	if len(rep.Results) != 1 || rep.Results[0].State != CircuitOpen || rep.Results[0].ConsecutiveFailures != 1 {
		t.Fatalf("401 must open after one confirmation, results=%+v", rep.Results)
	}
	st, err := LoadState(statePath)
	if err != nil {
		t.Fatalf("load 401 state: %v", err)
	}
	if cst := st.Channels["subq"]; cst == nil || cst.State != CircuitOpen || cst.ConsecutiveFailures != 1 {
		t.Fatalf("401 persisted state = %+v", cst)
	}
	if class, state, failures := tickResultRow(t, store, tick.TickID, "subq"); class != string(ClassAuthDisabled) || state != string(CircuitOpen) || failures != 1 {
		t.Fatalf("401 db row class=%s state=%s failures=%d", class, state, failures)
	}

	payURL := newPaymentRequiredUpstream(t)
	cfg402 := v2SingleConfig(payURL)
	state402 := filepath.Join(dir, "state-402.json")
	rep, tick, err = RunProbeTick(context.Background(), cfg402, state402, store, TickerOptions{
		TickID: "tick-402",
		Probe:  tickProbeOptions(now, secret, inbox),
	})
	if err != nil {
		t.Fatalf("402 tick: %v", err)
	}
	if len(rep.Results) != 1 || rep.Results[0].State != CircuitOpen || rep.Results[0].ConsecutiveFailures != 1 {
		t.Fatalf("402 must open after one confirmation, results=%+v", rep.Results)
	}
	if class, state, failures := tickResultRow(t, store, tick.TickID, "subq"); class != string(ClassAuthDisabled) || state != string(CircuitOpen) || failures != 1 {
		t.Fatalf("402 db row class=%s state=%s failures=%d", class, state, failures)
	}
}

// Fail-first fixture: 429/503 transfer after TWO consecutive failures and a
// success clears the counter.
func TestProbeTickFailFirst429And503TwoConsecutiveAndReset(t *testing.T) {
	const secret = "TICKER_SECRET_TRANSIENT"
	now := time.Date(2026, 12, 23, 1, 10, 0, 0, time.UTC)
	dir := t.TempDir()
	store := openTickerTestDB(t, filepath.Join(dir, "bridge.db"))
	up := newFakeUpstream(t, secret)
	cfg := v2SingleConfig(up.baseURL("ok"))
	statePath := filepath.Join(dir, "state.json")
	inbox := filepath.Join(dir, "inbox")
	run := func(id string, at time.Time) ProbeReport {
		t.Helper()
		rep, _, err := RunProbeTick(context.Background(), cfg, statePath, store, TickerOptions{
			TickID: id,
			Probe:  tickProbeOptions(at, secret, inbox),
		})
		if err != nil {
			t.Fatalf("tick %s: %v", id, err)
		}
		return rep
	}

	up.setMode("rate")
	rep := run("429-1", now)
	if got := rep.Results[0]; got.State != CircuitClosed || got.ConsecutiveFailures != 1 {
		t.Fatalf("429 first failure = %+v, want closed/count=1", got)
	}
	// A success between failures clears the consecutive counter.
	up.setMode("ok")
	run("reset-ok", now)
	up.setMode("rate")
	run("429-a", now)
	rep = run("429-b", now)
	if got := rep.Results[0]; got.State != CircuitOpen || got.ConsecutiveFailures != 2 {
		t.Fatalf("429 second consecutive failure = %+v, want open/count=2", got)
	}
	if _, state, failures := tickResultRow(t, store, "429-b", "subq"); state != string(CircuitOpen) || failures != 2 {
		t.Fatalf("429 db row state=%s failures=%d", state, failures)
	}

	// 503 uses the same two-confirmation threshold on a fresh state path.
	state503 := filepath.Join(dir, "state-503.json")
	run503 := func(id string) ProbeReport {
		t.Helper()
		rep, _, err := RunProbeTick(context.Background(), cfg, state503, store, TickerOptions{
			TickID: id,
			Probe:  tickProbeOptions(now, secret, inbox),
		})
		if err != nil {
			t.Fatalf("tick %s: %v", id, err)
		}
		return rep
	}
	up.setMode("down")
	rep = run503("503-1")
	if got := rep.Results[0]; got.State != CircuitClosed || got.ConsecutiveFailures != 1 {
		t.Fatalf("503 first failure = %+v, want closed/count=1", got)
	}
	rep = run503("503-2")
	if got := rep.Results[0]; got.State != CircuitOpen || got.ConsecutiveFailures != 2 {
		t.Fatalf("503 second consecutive failure = %+v, want open/count=2", got)
	}
}

// Fail-first fixture: an open channel whose cooldown elapsed probes once in
// half_open and switches back to closed on success.
func TestProbeTickHalfOpenSwitchBack(t *testing.T) {
	const secret = "TICKER_SECRET_HALFOPEN"
	now := time.Date(2026, 12, 23, 1, 20, 0, 0, time.UTC)
	dir := t.TempDir()
	store := openTickerTestDB(t, filepath.Join(dir, "bridge.db"))
	up := newFakeUpstream(t, secret)
	cfg := v2SingleConfig(up.baseURL("ok"))
	statePath := filepath.Join(dir, "state.json")
	inbox := filepath.Join(dir, "inbox")
	up.setMode("down")
	for i, id := range []string{"open-1", "open-2"} {
		if _, _, err := RunProbeTick(context.Background(), cfg, statePath, store, TickerOptions{
			TickID: id,
			Probe:  tickProbeOptions(now.Add(time.Duration(i)*time.Second), secret, inbox),
		}); err != nil {
			t.Fatalf("open tick %s: %v", id, err)
		}
	}
	st, err := LoadState(statePath)
	if err != nil {
		t.Fatalf("load open state: %v", err)
	}
	if cst := st.Channels["subq"]; cst == nil || cst.State != CircuitOpen {
		t.Fatalf("precondition open state = %+v", cst)
	}

	// Advance past the short cooldown; the next probe is the single half-open
	// probe and a 200 switches the breaker back to closed.
	up.setMode("ok")
	halfNow := time.UnixMilli(st.Channels["subq"].CooldownUntilMS).Add(time.Second)
	rep, _, err := RunProbeTick(context.Background(), cfg, statePath, store, TickerOptions{
		TickID: "half-open-ok",
		Probe:  tickProbeOptions(halfNow, secret, inbox),
	})
	if err != nil {
		t.Fatalf("half-open tick: %v", err)
	}
	if got := rep.Results[0]; got.State != CircuitClosed || !got.ObservedPass || got.Quota != 1 {
		t.Fatalf("half-open success = %+v, want closed/observed/quota=1", got)
	}
	st, err = LoadState(statePath)
	if err != nil {
		t.Fatalf("load recovered state: %v", err)
	}
	if cst := st.Channels["subq"]; cst == nil || cst.State != CircuitClosed || cst.ConsecutiveFailures != 0 {
		t.Fatalf("half-open switch back state = %+v", cst)
	}
}

func TestRunProbeTickerRecordsEachTick(t *testing.T) {
	const secret = "TICKER_SECRET_LOOP"
	now := time.Date(2026, 12, 23, 1, 30, 0, 0, time.UTC)
	dir := t.TempDir()
	store := openTickerTestDB(t, filepath.Join(dir, "bridge.db"))
	up := newFakeUpstream(t, secret)
	cfg := v2SingleConfig(up.baseURL("ok"))
	ticks, err := RunProbeTicker(context.Background(), cfg, filepath.Join(dir, "state.json"), store, TickerOptions{
		Interval: time.Millisecond,
		Ticks:    2,
		TickID:   "loop",
		Probe:    tickProbeOptions(now, secret, filepath.Join(dir, "inbox")),
	})
	if err != nil {
		t.Fatalf("ticker: %v", err)
	}
	if len(ticks) != 2 {
		t.Fatalf("ticker returned %d ticks, want 2", len(ticks))
	}
	var rows int
	if err := store.SQL().QueryRow(`SELECT COUNT(*) FROM channel_probe_ticks`).Scan(&rows); err != nil {
		t.Fatalf("count ticks: %v", err)
	}
	if rows != 2 {
		t.Fatalf("db tick rows = %d, want 2", rows)
	}
}
