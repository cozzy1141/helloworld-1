package credbroker

import (
	"context"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// newDispatchHarness starts the real admin plane on a unix socket, so the tests
// exercise the same issue/renew/revoke path acp-remote uses (no direct Store
// shortcut).
func newDispatchHarness(t *testing.T) (*AdminClient, *Store, *AuditLog, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := OpenStore("")
	if err != nil {
		t.Fatal(err)
	}
	auditPath := filepath.Join(dir, "audit.jsonl")
	audit, err := OpenAuditLog(auditPath)
	if err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "admin.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sock, 0o600); err != nil {
		t.Fatal(err)
	}
	hs := &http.Server{Handler: NewServer(store, audit, map[string]Entry{}).AdminHandler()}
	go func() { _ = hs.Serve(ln) }()
	t.Cleanup(func() {
		_ = hs.Close()
		_ = ln.Close()
	})
	return NewAdminClient(sock), store, audit, auditPath
}

func dispatchSpec() DispatchSpec {
	return DispatchSpec{
		Trace: "tr-dispatch", Session: "sess-1", Lane: "lane-1", Backend: "colab",
		Lease: "lease-1", Repo: "owner/demo.git", TTL: 30 * time.Minute, MaxTTL: 8 * time.Hour,
		Grants: []Grant{{
			Entry: "git/github", Ops: []string{OpFetch, OpPush},
			RefAllow: []string{"refs/heads/fix/*", "refs/heads/feat/*"},
			RefDeny:  []string{"refs/heads/beta", "refs/heads/main"},
		}},
	}
}

func TestDispatchIssueBindsSettlesAndAudits(t *testing.T) {
	client, store, _, auditPath := newDispatchHarness(t)
	const upstreamPlaceholder = "upstream-secret-value-1234567890"

	h, err := client.Issue(context.Background(), dispatchSpec())
	if err != nil {
		t.Fatalf("issue: %v", err)
	}
	if !strings.HasPrefix(h.Token, TokenPrefixGit) {
		t.Fatalf("token prefix: %q", h.Token)
	}
	if h.ID == "" || h.Lane != "lane-1" || h.Lease != "lease-1" || h.Backend != "colab" || h.Repo != "owner/demo.git" {
		t.Fatalf("bindings not carried: %+v", h)
	}
	if d := h.MaxExpiresAt.Sub(time.Now()); d <= 0 || d >= 24*time.Hour {
		t.Fatalf("max expiry %s must be positive and below 24h", d)
	}
	cap, err := store.Lookup(h.Token)
	if err != nil {
		t.Fatal(err)
	}
	if cap.Trace != "tr-dispatch" || cap.Lane != "lane-1" || cap.Backend != "colab" || cap.Lease != "lease-1" {
		t.Fatalf("store record lost bindings: %+v", cap)
	}
	if len(cap.Grants) != 1 || cap.Grants[0].Entry != "git/github" ||
		!containsOp(cap.Grants[0].Ops, OpPush) || len(cap.Grants[0].RefAllow) != 2 {
		t.Fatalf("store record lost grants: %+v", cap.Grants)
	}
	if d := cap.Authorize(time.Now(), "git/github", "owner/demo.git", OpPush, "refs/heads/fix/x"); d != nil {
		t.Fatalf("fix branch should be allowed: %v", d)
	}
	for _, ref := range []string{"refs/heads/beta", "refs/heads/main"} {
		if d := cap.Authorize(time.Now(), "git/github", "owner/demo.git", OpPush, ref); d == nil || d.Code != CodeProtectedRef {
			t.Fatalf("%s must be protected, got %+v", ref, d)
		}
	}
	if d := cap.Authorize(time.Now(), "git/github", "owner/demo.git", OpPush, "refs/heads/release/x"); d == nil || d.Code != CodeScopeExceeded {
		t.Fatalf("out-of-scope branch must be denied, got %+v", d)
	}
	if d := cap.Authorize(time.Now(), "git/other", "owner/demo.git", OpFetch, ""); d == nil || d.Code != CodeEntryNotAllowed {
		t.Fatalf("other entry must be denied, got %+v", d)
	}

	// The lane environment carries the capability and no upstream value.
	env := strings.Join(DispatchEnv(h.Token, "https://cred.example/v1", h.Lane, h.ID, h.ExpiresAt, h.MaxExpiresAt), "\n")
	if !strings.Contains(env, EnvCredToken+"="+h.Token) || !strings.Contains(env, EnvCredURL+"=https://cred.example/v1") {
		t.Fatalf("capability env missing: %s", env)
	}
	if strings.Contains(env, upstreamPlaceholder) || strings.Contains(env, "github_pat_") {
		t.Fatalf("lane env leaked an upstream credential: %s", env)
	}

	// Settlement revokes immediately; a second settle is an idempotent no-op.
	if err := h.Settle("turn-end"); err != nil {
		t.Fatalf("settle: %v", err)
	}
	if err := h.Settle("turn-end"); err != nil {
		t.Fatalf("second settle must be idempotent: %v", err)
	}
	if _, d := store.Authorize(h.Token, "git/github", "owner/demo.git", OpPush, "refs/heads/fix/x"); d == nil || d.Code != CodeTokenRevoked {
		t.Fatalf("use after settle must be revoked, got %+v", d)
	}

	assertNoSecrets(t, auditPath, h.Token, upstreamPlaceholder)
	evs := eventsAt(t, auditPath)
	var issue, revoke bool
	for _, ev := range evs {
		if ev.Event == "cap.issue" && ev.TokenID == h.ID && ev.Lane == "lane-1" {
			issue = true
		}
		if ev.Event == "cap.revoke" && ev.TokenID == h.ID {
			revoke = true
		}
	}
	if !issue || !revoke {
		t.Fatalf("audit missing issue/revoke rows: %+v", evs)
	}
}

func TestDispatchExpiryAndRenewCap(t *testing.T) {
	client, store, _, _ := newDispatchHarness(t)

	// Expiry is derived from the store clock; no explicit revoke is needed.
	spec := dispatchSpec()
	spec.TTL = time.Minute
	spec.MaxTTL = 2 * time.Minute
	h, err := client.Issue(context.Background(), spec)
	if err != nil {
		t.Fatal(err)
	}
	base := time.Now()
	store.SetClock(func() time.Time { return base.Add(2 * time.Minute) })
	if d := h.closed; d {
		t.Fatal("handle should still be open")
	}
	cap, _ := store.Lookup(h.Token)
	if d := cap.Authorize(base.Add(2*time.Minute), "git/github", "owner/demo.git", OpFetch, ""); d == nil || d.Code != CodeTokenExpired {
		t.Fatalf("expired token must be denied, got %+v", d)
	}

	// Sliding renewal cannot pass max_exp, and the absolute ceiling is <24h.
	store.SetClock(time.Now)
	h2, err := client.Issue(context.Background(), spec)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h2.Renew(time.Minute); err != nil {
		t.Fatalf("first renew inside max_exp should succeed: %v", err)
	}
	if _, err := h2.Renew(2 * time.Minute); err == nil {
		t.Fatal("renew past max_exp must fail")
	}
	if MaxTokenLife >= 24*time.Hour {
		t.Fatalf("MaxTokenLife %s must stay below 24h", MaxTokenLife)
	}
}

func TestDispatchDeclarationRestrictions(t *testing.T) {
	base := dispatchSpec()
	cases := map[string]func(*DispatchSpec){
		"force":  func(s *DispatchSpec) { s.Grants[0].Force = true },
		"delete": func(s *DispatchSpec) { s.Grants[0].Delete = true },
		"no branch pattern": func(s *DispatchSpec) {
			s.Grants[0].RefAllow = nil
		},
		"protected pattern": func(s *DispatchSpec) {
			s.Grants[0].RefAllow = []string{"refs/heads/beta"}
		},
		"integration flag": func(s *DispatchSpec) {
			s.Grants[0].AllowIntegration = true
		},
		"24h cap": func(s *DispatchSpec) {
			s.MaxTTL = 24 * time.Hour
		},
		"max below ttl": func(s *DispatchSpec) {
			s.TTL = 2 * time.Hour
			s.MaxTTL = time.Hour
		},
		"missing repo":        func(s *DispatchSpec) { s.Repo = "" },
		"owner wildcard repo": func(s *DispatchSpec) { s.Repo = "*/*.git" },
		"traversal repo":      func(s *DispatchSpec) { s.Repo = "owner/../x.git" },
		"empty repo segment":  func(s *DispatchSpec) { s.Repo = "owner//x.git" },
		"mixed kinds": func(s *DispatchSpec) {
			s.Grants = append(s.Grants, Grant{Entry: "ai/x", Ops: []string{OpChat}, Models: []string{"m"}, QuotaRequests: 1})
		},
	}
	for name, mutate := range cases {
		spec := base
		spec.Grants = respGrants(base.Grants)
		mutate(&spec)
		if err := spec.Validate(); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
}

// TestE2EDispatchIssuedCapability proves the dispatch-issued token (not a
// hand-issued store token) is what the lane holds, and that the stage1-3
// policy still denies protected refs, out-of-scope branches, force pushes and
// use after settlement.
func TestE2EDispatchIssuedCapability(t *testing.T) {
	e := newE2E(t, defaultE2EGrants())
	spec := DispatchSpec{
		Trace: "tr-e2e-dispatch", Lane: "lane-e2e", Backend: "codex", Lease: "lease-e2e",
		Repo: "owner/demo.git", TTL: 30 * time.Minute, MaxTTL: 8 * time.Hour,
		Grants: defaultE2EGrants(),
	}
	in, err := spec.Normalize()
	if err != nil {
		t.Fatal(err)
	}
	token, _, err := e.store.Issue(in)
	if err != nil {
		t.Fatal(err)
	}
	e.token = token

	work := e.clone("work-dispatch")
	e.mustRun(work, "checkout", "-q", "-b", "fix/dispatch")
	e.commit(work, "DISPATCH.md", "dispatch\n", "dispatch change")
	if out, err := e.run(work, append(authArgs(token), "push", "-q", "origin", "HEAD:refs/heads/fix/dispatch")...); err != nil {
		t.Fatalf("dispatch capability should push fix/*: %v\n%s", err, out)
	}

	for _, ref := range []string{"refs/heads/beta", "refs/heads/main"} {
		e.commit(work, "DENY.md", ref+"\n", "denied "+ref)
		out, err := e.run(work, append(authArgs(token), "push", "-q", "origin", "HEAD:"+ref)...)
		if err == nil {
			t.Fatalf("push to %s must fail:\n%s", ref, out)
		}
		if ev := e.lastDeny(); ev == nil || ev.Code != string(CodeProtectedRef) {
			t.Fatalf("%s: want protected-ref, got %+v", ref, ev)
		}
	}

	e.commit(work, "RELEASE.md", "release\n", "release")
	if out, err := e.run(work, append(authArgs(token), "push", "-q", "origin", "HEAD:refs/heads/release/x")...); err == nil {
		t.Fatalf("out-of-scope branch must fail:\n%s", out)
	}
	if ev := e.lastDeny(); ev == nil || ev.Code != string(CodeScopeExceeded) {
		t.Fatalf("want scope-exceeded, got %+v", ev)
	}

	// Force: move fix/dispatch to a non-descendant commit and push --force.
	before := e.bareRev("refs/heads/fix/dispatch")
	e.fetch(work)
	e.mustRun(work, "checkout", "-q", "-B", "fix/dispatch", "origin/fix/dispatch")
	e.mustRun(work, "reset", "-q", "--hard", "origin/main")
	e.commit(work, "FORCED.md", "forced\n", "forced")
	if out, err := e.run(work, append(authArgs(token), "push", "-q", "--force", "origin", "HEAD:refs/heads/fix/dispatch")...); err == nil {
		t.Fatalf("force push must fail:\n%s", out)
	}
	if after := e.bareRev("refs/heads/fix/dispatch"); after != before {
		t.Fatalf("force push moved the remote ref: %s -> %s", before, after)
	}
	if ev := e.lastDeny(); ev == nil || ev.Code != string(CodeNonFastForward) {
		t.Fatalf("want non-fast-forward, got %+v", ev)
	}

	// Settlement (or a lost lane) revokes; the same token is then unusable.
	if _, err := e.store.Revoke(token, "dispatch-settle"); err != nil {
		t.Fatal(err)
	}
	out, err := e.run(work, append(authArgs(token), "ls-remote", "origin")...)
	if err == nil {
		t.Fatalf("use after revoke must fail:\n%s", out)
	}
	if ev := e.lastDeny(); ev == nil || ev.Code != string(CodeTokenRevoked) {
		t.Fatalf("want token-revoked, got %+v", ev)
	}

	upstream := os.Getenv("CREDBROKER_TEST_UPSTREAM_TOKEN")
	env := strings.Join(DispatchEnv(token, "https://cred.example/v1", spec.Lane, "id", time.Now().Add(time.Minute), time.Now().Add(time.Hour)), "\n")
	if upstream != "" && strings.Contains(env, upstream) {
		t.Fatal("lane env contains the upstream credential")
	}
	assertNoSecrets(t, e.auditFn, token, upstream)
}
