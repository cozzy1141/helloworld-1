package credevents

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/credbroker"
)

// trafficSmokeDir keeps the smoke DB when the operator asks for it, so the
// same real rows can be inspected with `bridge db cred-traffic` afterwards.
func trafficSmokeDir(t *testing.T) string {
	t.Helper()
	if d := strings.TrimSpace(os.Getenv("BRIDGE_TRAFFIC_SMOKE_DIR")); d != "" {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
		return d
	}
	return t.TempDir()
}

// TestGitRelayTrafficCoversDenyAndPersistsToDB drives the real broker HTTP
// handler (not a stub) through allow, unknown-token deny, malformed push deny
// and malformed-route deny exchanges, with the broker audit sink writing into
// a real SQLite cred_events DB. Every exchange must leave exactly one
// traffic.git row carrying measured bytes; repo/lane attribution must be
// present whenever the route/capability made them knowable.
func TestGitRelayTrafficCoversDenyAndPersistsToDB(t *testing.T) {
	dir := trafficSmokeDir(t)
	sink := OpenSink(Options{Path: filepath.Join(dir, "bridge.db"), Spool: filepath.Join(dir, "spool.jsonl")})
	defer sink.Close()

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if strings.HasSuffix(r.URL.Path, "/info/refs") {
			w.Header().Set("Content-Type", "application/x-git-upload-pack-advertisement")
			_, _ = io.WriteString(w, "001e# service=git-upload-pack\n0000advert")
			return
		}
		w.Header().Set("Content-Type", "application/x-git-upload-pack-result")
		_, _ = io.WriteString(w, "pack-result-bytes")
	}))
	defer upstream.Close()

	t.Setenv("CREDBROKER_TEST_UPSTREAM_TOKEN", "upstream-secret-value-1234567890")
	store, err := credbroker.OpenStore("")
	if err != nil {
		t.Fatal(err)
	}
	token, _, err := store.Issue(credbroker.IssueInput{
		Trace: "tr-db", Lane: "lane-db", Session: "sess-db", Backend: "codex",
		Lease: "lease-db", Repo: "owner/demo.git", TTL: 30 * time.Minute,
		Grants: []credbroker.Grant{{
			Entry: "git/test", Ops: []string{credbroker.OpFetch, credbroker.OpPush},
			RefAllow: []string{"refs/heads/fix/*"},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	audit, err := credbroker.OpenAuditLog("")
	if err != nil {
		t.Fatal(err)
	}
	audit.SetSink(NewBrokerAuditSink(sink))
	srv := credbroker.NewServer(store, audit, map[string]credbroker.Entry{
		"git/test": {
			Name: "git/test", Upstream: upstream.URL, Username: "x-access-token",
			TokenEnv: "CREDBROKER_TEST_UPSTREAM_TOKEN",
		},
	})
	relay := httptest.NewServer(srv.DataHandler())
	defer relay.Close()

	base := "/v1/git/git%2Ftest/owner/demo.git"
	do := func(method, path, body, auth string) int {
		t.Helper()
		req, err := http.NewRequest(method, relay.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if auth != "" {
			req.Header.Set("Authorization", "Bearer "+auth)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/x-git-upload-pack-request")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)
		return resp.StatusCode
	}

	if got := do(http.MethodGet, base+"/info/refs?service=git-upload-pack", "", token); got != http.StatusOK {
		t.Fatalf("fetch info/refs status = %d", got)
	}
	if got := do(http.MethodPost, base+"/git-upload-pack", "want-have-negotiation", token); got != http.StatusOK {
		t.Fatalf("fetch upload-pack status = %d", got)
	}
	if got := do(http.MethodGet, base+"/info/refs?service=git-receive-pack", "", "cbt_unknown_token"); got != http.StatusUnauthorized {
		t.Fatalf("unknown-token push info/refs status = %d", got)
	}
	if got := do(http.MethodPost, base+"/git-receive-pack", "garbage", token); got != http.StatusBadRequest {
		t.Fatalf("malformed push status = %d", got)
	}
	if got := do(http.MethodGet, "/v1/git/git%2Ftest/nope", "", token); got != http.StatusBadRequest {
		t.Fatalf("malformed route status = %d", got)
	}

	st := sink.Store()
	if st == nil {
		t.Fatal("audit sink did not open the DB")
	}
	ctx := context.Background()
	stats, err := st.TrafficStatsFor(ctx, TrafficQuery{SinceMS: 1})
	if err != nil {
		t.Fatal(err)
	}
	if stats.Requests != 5 {
		t.Fatalf("traffic requests = %d, want 5 (one row per exchange)", stats.Requests)
	}
	if stats.BytesOut == 0 {
		t.Fatal("traffic bytes_out = 0")
	}
	if stats.BytesIn == 0 {
		t.Fatal("traffic bytes_in = 0")
	}
	if stats.Attribution.Lane != 3 || stats.Attribution.Repo != 4 {
		t.Fatalf("attribution = %+v, want lane=3 repo=4", stats.Attribution)
	}
	if stats.Attribution.LanePct != 60 || stats.Attribution.RepoPct != 80 {
		t.Fatalf("attribution pct = %+v, want 60/80", stats.Attribution)
	}
	var laneBucket bool
	for _, b := range stats.ByLane {
		if b.Key == "lane-db" && b.Requests == 3 && b.BytesOut > 0 {
			laneBucket = true
		}
	}
	if !laneBucket {
		t.Fatalf("ByLane = %+v, want lane-db requests=3 with bytes", stats.ByLane)
	}

	rows, err := st.QueryEvents(ctx, EventQuery{Event: "traffic.git", Limit: 100})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 5 {
		t.Fatalf("traffic rows = %d, want 5", len(rows))
	}
	var denied, deniedWithBytesIn int
	for _, ev := range rows {
		if ev.BytesOut <= 0 {
			t.Fatalf("traffic row without bytes_out: %+v", ev)
		}
		if ev.Decision == "deny" {
			denied++
			if ev.Code == "" {
				t.Fatalf("denied traffic row without denial code: %+v", ev)
			}
			if ev.BytesIn > 0 {
				deniedWithBytesIn++
			}
		}
	}
	if denied != 3 {
		t.Fatalf("denied traffic rows = %d, want 3", denied)
	}
	if deniedWithBytesIn == 0 {
		t.Fatal("no denied traffic row recorded request bytes")
	}
}
