package channelhealth

import (
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
)

// failFirstUpstream returns one status for every chat request and counts the
// requests it saw. The probe never reaches the tool stage on a failed chat.
func failFirstUpstream(t *testing.T, status int) (*httptest.Server, *int) {
	t.Helper()
	requests := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, `{"error":{"code":"FIXTURE","message":"RAW_BODY_LEAK_MARKER"}}`)
	}))
	t.Cleanup(srv.Close)
	return srv, &requests
}

// Fail-first fixture: 504 is a bounded retry class (3 attempts max) and still
// counts as ONE breaker failure; 400 is recorded but never counts or opens the
// breaker. Before the classification policy these fail: 504 made 1 request and
// 400 opened the circuit on the second probe.
func TestProbeFailFirst504BoundedAnd400NotCounted(t *testing.T) {
	const secret = "CLASSIFY_FIXTURE_SECRET"
	now := time.Date(2026, 12, 23, 9, 0, 0, 0, time.UTC)

	t.Run("504_bounded_three_attempts_one_failure", func(t *testing.T) {
		srv, seen := failFirstUpstream(t, http.StatusGatewayTimeout)
		cfg := v2SingleConfig(srv.URL)
		statePath := filepath.Join(t.TempDir(), "state-504.json")
		nowFn := func() time.Time { return now }

		rep, err := ProbeAll(cfg, statePath, ProbeOptions{Now: nowFn, Lookup: testLookup(secret), Timeout: time.Second})
		if err != nil {
			t.Fatal(err)
		}
		r := rep.Results[0]
		if r.Requests != 3 || *seen != 3 {
			t.Fatalf("504 must stay bounded at 3 attempts: result.requests=%d upstream=%d", r.Requests, *seen)
		}
		if r.State != CircuitClosed || r.ConsecutiveFailures != 1 {
			t.Fatalf("first 504 must count once and stay closed: %+v", r)
		}

		rep, err = ProbeAll(cfg, statePath, ProbeOptions{Now: nowFn, Lookup: testLookup(secret), Timeout: time.Second})
		if err != nil {
			t.Fatal(err)
		}
		r = rep.Results[0]
		if r.State != CircuitOpen || r.ConsecutiveFailures != 2 {
			t.Fatalf("second 504 must open after two counted failures: %+v", r)
		}
	})

	t.Run("400_recorded_but_never_counts", func(t *testing.T) {
		srv, _ := failFirstUpstream(t, http.StatusBadRequest)
		cfg := v2SingleConfig(srv.URL)
		statePath := filepath.Join(t.TempDir(), "state-400.json")
		nowFn := func() time.Time { return now }

		for i := 0; i < 3; i++ {
			rep, err := ProbeAll(cfg, statePath, ProbeOptions{Now: nowFn, Lookup: testLookup(secret), Timeout: time.Second})
			if err != nil {
				t.Fatal(err)
			}
			r := rep.Results[0]
			if r.Classification != "bad_request" {
				t.Fatalf("probe %d: 400 classification = %q, want bad_request", i+1, r.Classification)
			}
			if r.State != CircuitClosed || r.ConsecutiveFailures != 0 {
				t.Fatalf("probe %d: 400 must never count toward the breaker: %+v", i+1, r)
			}
		}
	})
}
