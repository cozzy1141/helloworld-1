package credbroker

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Broker pack-invariant, fetch direction (PLAN §1.2).
//
// Contract: once direct fetch is live AND the separate enforce switch is on
// (config.direct_fetch_enforce, default off so enabling the exchange alone
// never flips live behaviour), the broker relay must refuse fetch traffic for
// repositories mapped to the GitHub App installation instead of forwarding
// upload-pack packfiles. The refusal covers both fetch endpoints:
//
//   - POST git-upload-pack (the packfile itself), and
//   - GET info/refs?service=git-upload-pack (the fetch advertisement).
//
// The advertisement is refused too, deliberately: letting it through would
// keep ref discovery (ls-remote) on the broker and then fail the clone
// mid-flight at upload-pack with a confusing error. Refusing at the
// advertisement fails fast with a code that names the direct path.
//
// Push is NOT refused in this round: push-direct is not wired yet, so
// refusing receive-pack (or its advertisement) would break every lane push.
// The receive-pack pack therefore still crosses the broker; that half of the
// pack invariant stays open until push-direct lands.
//
// Note on the repo table: the direct-fetch table (defaultDirectFetchRepoIDs)
// contains bridge, colab-lab, one-agent, newapi AND okx. A table-external
// example below therefore uses stickland1101/management, not okx.

type enforceFixture struct {
	srv       *Server
	store     *Store
	auditPath string
	hits      atomic.Int64
}

func newEnforceFixture(t *testing.T) *enforceFixture {
	t.Helper()
	f := &enforceFixture{}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.hits.Add(1)
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/x-git-upload-pack-result")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("PACK-upstream-bytes"))
	}))
	t.Cleanup(upstream.Close)

	t.Setenv("CREDBROKER_TEST_ENFORCE_TOKEN", "upstream-secret-value-1234567890")
	store, err := OpenStore("")
	if err != nil {
		t.Fatal(err)
	}
	f.store = store
	f.auditPath = filepath.Join(t.TempDir(), "audit.jsonl")
	audit, err := OpenAuditLog(f.auditPath)
	if err != nil {
		t.Fatal(err)
	}
	entry := Entry{
		Name:     "git/test",
		Upstream: upstream.URL,
		Username: "x-access-token",
		TokenEnv: "CREDBROKER_TEST_ENFORCE_TOKEN",
	}
	f.srv = NewServer(store, audit, map[string]Entry{"git/test": entry})
	return f
}

// token issues a capability bound to exactly repo with fetch+push on git/test.
func (f *enforceFixture) token(t *testing.T, repo string) string {
	t.Helper()
	token, _, err := f.store.Issue(IssueInput{
		Trace: "tr-enforce", Lane: "lane-enforce", Session: "sess-enforce",
		Backend: "codex", Lease: "lease-enforce", Repo: repo,
		TTL: 30 * time.Minute,
		Grants: []Grant{{
			Entry:    "git/test",
			Ops:      []string{OpFetch, OpPush},
			RefAllow: []string{"refs/heads/fix/*"},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return token
}

// do drives one git smart-HTTP request through the real data handler.
// repo is owner/name without the .git suffix; tail is the endpoint path
// (optionally with a query string).
func (f *enforceFixture) do(t *testing.T, method, repo, tail, token string) *httptest.ResponseRecorder {
	t.Helper()
	url := "/v1/git/git%2Ftest/" + repo + ".git/" + tail
	var body io.Reader
	if method == http.MethodPost {
		body = strings.NewReader("0000")
	}
	req := httptest.NewRequest(method, url, body)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	f.srv.DataHandler().ServeHTTP(rec, req)
	return rec
}

func (f *enforceFixture) events(t *testing.T) []Event {
	t.Helper()
	file, err := os.Open(f.auditPath)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var out []Event
	sc := bufio.NewScanner(file)
	sc.Buffer(make([]byte, 0, 64*1024), 1<<20)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		var ev Event
		if err := json.Unmarshal(line, &ev); err != nil {
			t.Fatalf("audit line is not JSON: %v: %s", err, line)
		}
		out = append(out, ev)
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func (f *enforceFixture) trafficRows(t *testing.T) []Event {
	t.Helper()
	var out []Event
	for _, ev := range f.events(t) {
		if ev.Event == "traffic.git" {
			out = append(out, ev)
		}
	}
	return out
}

func TestRelayRejectsPackWhenDirectOn(t *testing.T) {
	const directRepo = "stickland1101/bridge" // in defaultDirectFetchRepoIDs

	t.Run("EnforceOnUploadPackRejected", func(t *testing.T) {
		f := newEnforceFixture(t)
		f.srv.Git.SetDirectFetchEnforce(true, nil)
		rec := f.do(t, http.MethodPost, directRepo, "git-upload-pack", f.token(t, directRepo))
		if rec.Code == http.StatusOK {
			t.Fatalf("upload-pack for direct repo was forwarded: status=%d body=%q", rec.Code, rec.Body.String())
		}
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403; body=%q", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), string(CodeDirectFetchRequired)) {
			t.Fatalf("denial body %q does not carry code %q", rec.Body.String(), CodeDirectFetchRequired)
		}
		if got := f.hits.Load(); got != 0 {
			t.Fatalf("upstream hits = %d, want 0 (pack must not cross the broker)", got)
		}
		rows := f.trafficRows(t)
		if len(rows) != 1 {
			t.Fatalf("traffic.git rows = %d, want exactly 1: %+v", len(rows), rows)
		}
		row := rows[0]
		if row.Decision != "deny" || row.Result != "denied" || row.Code != string(CodeDirectFetchRequired) {
			t.Fatalf("traffic row = %+v, want denied with code %q", row, CodeDirectFetchRequired)
		}
		if row.Op != OpFetch || row.Repo != directRepo+".git" {
			t.Fatalf("traffic row attribution op=%q repo=%q, want fetch %s.git", row.Op, row.Repo, directRepo)
		}
	})

	t.Run("EnforceOnFetchAdvertisementRejected", func(t *testing.T) {
		f := newEnforceFixture(t)
		f.srv.Git.SetDirectFetchEnforce(true, nil)
		rec := f.do(t, http.MethodGet, directRepo, "info/refs?service=git-upload-pack", f.token(t, directRepo))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("fetch advertisement status = %d, want 403; body=%q", rec.Code, rec.Body.String())
		}
		if got := f.hits.Load(); got != 0 {
			t.Fatalf("upstream hits = %d, want 0", got)
		}
		rows := f.trafficRows(t)
		if len(rows) != 1 || rows[0].Code != string(CodeDirectFetchRequired) || rows[0].Decision != "deny" {
			t.Fatalf("traffic rows = %+v, want one denied %q row", rows, CodeDirectFetchRequired)
		}
	})

	t.Run("EnforceOnDirectRepoCaseInsensitive", func(t *testing.T) {
		f := newEnforceFixture(t)
		f.srv.Git.SetDirectFetchEnforce(true, nil)
		rec := f.do(t, http.MethodPost, "Stickland1101/Bridge", "git-upload-pack", f.token(t, directRepo))
		if rec.Code != http.StatusForbidden {
			t.Fatalf("mixed-case direct repo status = %d, want 403; body=%q", rec.Code, rec.Body.String())
		}
		if got := f.hits.Load(); got != 0 {
			t.Fatalf("upstream hits = %d, want 0", got)
		}
	})

	// PASS_TO_PASS: enforce off (the default, including "direct-fetch
	// exchange enabled but enforce not yet flipped") keeps the legacy relay
	// behaviour byte-for-byte: the pack is forwarded as today.
	t.Run("EnforceOffForwardsAsBefore", func(t *testing.T) {
		f := newEnforceFixture(t)
		rec := f.do(t, http.MethodPost, directRepo, "git-upload-pack", f.token(t, directRepo))
		if rec.Code != http.StatusOK {
			t.Fatalf("enforce-off upload-pack status = %d, want 200; body=%q", rec.Code, rec.Body.String())
		}
		if got := f.hits.Load(); got != 1 {
			t.Fatalf("upstream hits = %d, want 1 (legacy forwarding)", got)
		}
	})

	// PASS_TO_PASS: a repository outside the direct-fetch table has no
	// direct path, so broker fetch must keep working with enforce on.
	t.Run("EnforceOnNonDirectRepoStillForwards", func(t *testing.T) {
		f := newEnforceFixture(t)
		f.srv.Git.SetDirectFetchEnforce(true, nil)
		const otherRepo = "stickland1101/management" // not in the five-repo table
		rec := f.do(t, http.MethodPost, otherRepo, "git-upload-pack", f.token(t, otherRepo))
		if rec.Code != http.StatusOK {
			t.Fatalf("non-direct repo upload-pack status = %d, want 200; body=%q", rec.Code, rec.Body.String())
		}
		if got := f.hits.Load(); got != 1 {
			t.Fatalf("upstream hits = %d, want 1", got)
		}
	})

	// Push direction is explicitly out of scope this round: with enforce on,
	// the receive-pack advertisement for a direct repo still forwards, and
	// receive-pack itself is not refused by this gate (push-direct is not
	// wired; refusing it would break every lane push).
	t.Run("EnforceOnPushAdvertisementNotRejected", func(t *testing.T) {
		f := newEnforceFixture(t)
		f.srv.Git.SetDirectFetchEnforce(true, nil)
		rec := f.do(t, http.MethodGet, directRepo, "info/refs?service=git-receive-pack", f.token(t, directRepo))
		if rec.Code != http.StatusOK {
			t.Fatalf("push advertisement status = %d, want 200; body=%q", rec.Code, rec.Body.String())
		}
		if got := f.hits.Load(); got != 1 {
			t.Fatalf("upstream hits = %d, want 1 (push still via broker)", got)
		}
	})
}

// The enforce switch must never be armable without the direct-fetch exchange:
// refusing broker fetch when lanes have no direct alternative would strand
// every fetch. Config validation fails closed on the half-configured state.
func TestDirectFetchEnforceRequiresDirectFetch(t *testing.T) {
	base := Config{
		AdminSocket: "/tmp/cred-broker-enforce-test.sock",
		StateDir:    "/tmp/cred-broker-enforce-test",
		Entries: []Entry{{
			Name: "git/test", Upstream: "https://github.com",
			Username: "x-access-token", TokenEnv: "CREDBROKER_TEST_ENFORCE_TOKEN",
		}},
	}
	half := base
	half.DirectFetchEnforce = true
	if err := half.Validate(); err == nil {
		t.Fatal("direct_fetch_enforce without direct_fetch must fail validation")
	}
	full := base
	full.Keystore = true
	full.KeyFile = "/tmp/cred-broker-enforce-test/master.key"
	full.DirectFetch = true
	full.DirectFetchEnforce = true
	if err := full.Validate(); err != nil {
		t.Fatalf("direct_fetch + direct_fetch_enforce must validate: %v", err)
	}
	off := base
	if err := off.Validate(); err != nil {
		t.Fatalf("default config (both off) must validate unchanged: %v", err)
	}
}
