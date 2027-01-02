package credbroker

// Mutation-strengthening tests for the decision-A resolve surface (PR#4):
// kind=github-actions policy normalisation + admin-socket resolve handler.
// change_kind=api, required classes: unit/integration/contract/regression.
// Exact status codes, exact error codes, exact audit rows and use-counts
// pin every allow/deny branch; the existing resolve test's Then is untouched.

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

const mutResolveSecret = "actions-fake-token-0123456789abcdef"

func mutActionsInput(name string) KeyInput {
	return KeyInput{
		Name:   name,
		Kind:   KeyKindGitHubActions,
		Policy: KeyPolicy{Repos: []string{"cozzy1141/helloworld-1"}, Refs: []string{"refs/heads/feature-agent-*"}},
		Secret: mutResolveSecret,
	}
}

func mutResolveServer(t *testing.T) (*keyFixture, http.Handler) {
	t.Helper()
	f := newKeyFixture(t)
	st, err := OpenStore("")
	if err != nil {
		t.Fatal(err)
	}
	srv := NewServer(st, f.ks.audit, nil)
	srv.SetKeyStore(f.ks)
	return f, srv.AdminHandler()
}

func mutPost(t *testing.T, h http.Handler, path, body string) (int, map[string]any, string) {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	h.ServeHTTP(rec, req)
	raw := rec.Body.String()
	var decoded map[string]any
	if err := json.Unmarshal([]byte(raw), &decoded); err != nil {
		t.Fatalf("POST %s status=%d body not JSON: %q", path, rec.Code, raw)
	}
	return rec.Code, decoded, raw
}

func mutAuditEvents(t *testing.T, f *keyFixture) []Event {
	t.Helper()
	raw, err := os.ReadFile(f.auditPath)
	if err != nil {
		t.Fatal(err)
	}
	var events []Event
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var ev Event
		if err := json.Unmarshal([]byte(line), &ev); err != nil {
			t.Fatalf("audit line not JSON: %q", line)
		}
		events = append(events, ev)
	}
	if bytes.Contains(raw, []byte(mutResolveSecret)) {
		t.Fatal("secret value leaked into audit log")
	}
	return events
}

func mutEventsNamed(events []Event, name string) []Event {
	var out []Event
	for _, ev := range events {
		if ev.Event == name {
			out = append(out, ev)
		}
	}
	return out
}

// ---------- policy normalisation / validation ----------

func TestMutGitHubActionsPolicyNormalisation(t *testing.T) {
	if KeyKindGitHubActions != "github-actions" || OpDispatch != "dispatch" {
		t.Fatalf("constants kind=%q op=%q", KeyKindGitHubActions, OpDispatch)
	}
	valid := KeyPolicy{Repos: []string{"cozzy1141/helloworld-1"}, Refs: []string{"refs/heads/feature-agent-*"}}
	// Empty ops default to exactly [dispatch].
	p, err := normalizePolicy(KeyKindGitHubActions, "github/x", valid)
	if err != nil || len(p.Ops) != 1 || p.Ops[0] != OpDispatch {
		t.Fatalf("default ops=%v err=%v, want [dispatch]", p.Ops, err)
	}
	// Explicit dispatch kept; repos/refs sorted+deduped by normList.
	p, err = normalizePolicy(KeyKindGitHubActions, "github/x", KeyPolicy{
		Ops:   []string{"dispatch"},
		Repos: []string{"b/repo", "a/repo", "b/repo", " a/repo "},
		Refs:  []string{"refs/heads/z", "refs/heads/a"},
	})
	if err != nil || len(p.Ops) != 1 || p.Ops[0] != "dispatch" ||
		strings.Join(p.Repos, ",") != "a/repo,b/repo" ||
		strings.Join(p.Refs, ",") != "refs/heads/a,refs/heads/z" {
		t.Fatalf("normalised=%+v err=%v", p, err)
	}
	cases := []struct {
		label  string
		policy KeyPolicy
		want   string
	}{
		{"fetch op", KeyPolicy{Ops: []string{"fetch"}, Repos: valid.Repos, Refs: valid.Refs}, `op "fetch" must be dispatch`},
		{"push op", KeyPolicy{Ops: []string{"push"}, Repos: valid.Repos, Refs: valid.Refs}, `op "push" must be dispatch`},
		{"dispatch plus fetch", KeyPolicy{Ops: []string{"dispatch", "fetch"}, Repos: valid.Repos, Refs: valid.Refs}, `op "fetch" must be dispatch`},
		{"uppercase dispatch", KeyPolicy{Ops: []string{"DISPATCH"}, Repos: valid.Repos, Refs: valid.Refs}, `op "DISPATCH" must be dispatch`},
		{"no repos", KeyPolicy{Refs: valid.Refs}, "needs repos+refs policy"},
		{"no refs", KeyPolicy{Repos: valid.Repos}, "needs repos+refs policy"},
		{"neither", KeyPolicy{}, "needs repos+refs policy"},
		{"empty-string repos only", KeyPolicy{Repos: []string{" "}, Refs: valid.Refs}, "needs repos+refs policy"},
		{"hosts set", KeyPolicy{Repos: valid.Repos, Refs: valid.Refs, Hosts: []string{"api.github.com"}}, "must not carry hosts/models"},
		{"models set", KeyPolicy{Repos: valid.Repos, Refs: valid.Refs, Models: []string{"gpt-*"}}, "must not carry hosts/models"},
		{"hosts and models", KeyPolicy{Repos: valid.Repos, Refs: valid.Refs, Hosts: []string{"h"}, Models: []string{"m"}}, "must not carry hosts/models"},
	}
	for _, c := range cases {
		if _, err := normalizePolicy(KeyKindGitHubActions, "github/x", c.policy); err == nil ||
			!strings.Contains(err.Error(), c.want) {
			t.Errorf("%s err=%v, want containing %q", c.label, err, c.want)
		}
	}
}

func TestMutGitHubActionsValidateKeyInput(t *testing.T) {
	in, err := validateKeyInput(mutActionsInput("github/cozzy1141"))
	if err != nil || in.Kind != KeyKindGitHubActions || len(in.Policy.Ops) != 1 ||
		in.Policy.Ops[0] != OpDispatch {
		t.Fatalf("valid input=%+v err=%v", in, err)
	}
	// Kind is trimmed+lowercased before the whitelist switch.
	spaced := mutActionsInput("github/cozzy1141")
	spaced.Kind = "  GitHub-Actions "
	in, err = validateKeyInput(spaced)
	if err != nil || in.Kind != "github-actions" {
		t.Fatalf("spaced kind=%q err=%v", in.Kind, err)
	}
	empty := mutActionsInput("github/x")
	empty.Kind = ""
	if _, err := validateKeyInput(empty); err == nil ||
		!strings.Contains(err.Error(), "needs a kind (git|ai|api|site|github-actions|login-session)") {
		t.Fatalf("empty kind err=%v", err)
	}
	unknown := mutActionsInput("github/x")
	unknown.Kind = "actions"
	if _, err := validateKeyInput(unknown); err == nil ||
		!strings.Contains(err.Error(), `unknown kind "actions" (git|ai|api|site|github-actions|login-session)`) {
		t.Fatalf("unknown kind err=%v", err)
	}
	// Put stores the defaulted op and metadata carries no secret.
	f := newKeyFixture(t)
	entry := f.put(mutActionsInput("github/cozzy1141"))
	if entry.Kind != KeyKindGitHubActions || len(entry.Policy.Ops) != 1 ||
		entry.Policy.Ops[0] != OpDispatch || entry.UseCount != 0 || entry.Status != "active" {
		t.Fatalf("stored entry=%+v", entry)
	}
	if bytes.Contains(f.rawKeyFile(), []byte(mutResolveSecret)) {
		t.Fatal("secret stored in clear in key file")
	}
}

// ---------- resolve handler: exact allow/deny contract ----------

func mutResolveBody(name, kind, repo, ref string) string {
	raw, _ := json.Marshal(map[string]string{
		"actor": "dash", "name": name, "kind": kind, "repo": repo, "ref": ref})
	return string(raw)
}

func TestMutResolveAllowExactAndAudit(t *testing.T) {
	f, admin := mutResolveServer(t)
	f.put(mutActionsInput("github/cozzy1141"))

	code, body, _ := mutPost(t, admin, "/v1/keystore/resolve",
		mutResolveBody("github/cozzy1141", "github-actions", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"))
	if code != http.StatusOK || body["ok"] != true || body["name"] != "github/cozzy1141" ||
		body["secret"] != mutResolveSecret || len(body) != 3 {
		t.Fatalf("allow code=%d body=%v", code, body)
	}
	entry, err := f.ks.Get("github/cozzy1141")
	if err != nil || entry.UseCount != 1 || entry.LastUsedAt.IsZero() {
		t.Fatalf("after 1 allow entry=%+v err=%v, want UseCount=1", entry, err)
	}
	events := mutAuditEvents(t, f)
	uses := mutEventsNamed(events, "key.use")
	if len(uses) != 1 || uses[0].Decision != "allow" || uses[0].Result != "ok" ||
		uses[0].Entry != "github/cozzy1141" || uses[0].Kind != "github-actions" {
		t.Fatalf("key.use audit=%+v", uses)
	}
	if denies := mutEventsNamed(events, "key.resolve"); len(denies) != 0 {
		t.Fatalf("allow wrote deny rows: %+v", denies)
	}
	// Second allow increments exactly once more.
	code, _, _ = mutPost(t, admin, "/v1/keystore/resolve",
		mutResolveBody("github/cozzy1141", "github-actions", "cozzy1141/helloworld-1", "refs/heads/feature-agent-"))
	if code != http.StatusOK {
		t.Fatalf("glob empty-suffix ref code=%d, want 200", code)
	}
	entry, _ = f.ks.Get("github/cozzy1141")
	if entry.UseCount != 2 {
		t.Fatalf("UseCount=%d want exactly 2", entry.UseCount)
	}
	if uses := mutEventsNamed(mutAuditEvents(t, f), "key.use"); len(uses) != 2 {
		t.Fatalf("key.use rows=%d want 2", len(uses))
	}
}

func TestMutResolveDenyTableExactCodesAndAudit(t *testing.T) {
	f, admin := mutResolveServer(t)
	f.put(mutActionsInput("github/cozzy1141"))
	// A git-kind entry that must never resolve here.
	f.put(KeyInput{Name: "git/http", Kind: KindGit, Secret: "git-fake-secret-0123456789",
		Policy: KeyPolicy{Ops: []string{"fetch"}, Repos: []string{"acme/demo"}, Refs: []string{"refs/heads/fix/*"}}})

	cases := []struct {
		label string
		body  string
		code  int
		errID string
	}{
		{"kind git", mutResolveBody("github/cozzy1141", "git", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"), 403, "resolve-kind-not-allowed"},
		{"kind ai", mutResolveBody("github/cozzy1141", "ai", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"), 403, "resolve-kind-not-allowed"},
		{"kind api", mutResolveBody("github/cozzy1141", "api", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"), 403, "resolve-kind-not-allowed"},
		{"kind site", mutResolveBody("github/cozzy1141", "site", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"), 403, "resolve-kind-not-allowed"},
		{"kind empty", mutResolveBody("github/cozzy1141", "", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"), 403, "resolve-kind-not-allowed"},
		{"kind uppercase", mutResolveBody("github/cozzy1141", "GitHub-Actions", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"), 403, "resolve-kind-not-allowed"},
		{"entry missing", mutResolveBody("github/ghost", "github-actions", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"), 404, "entry-not-found"},
		{"entry empty name", mutResolveBody("", "github-actions", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"), 404, "entry-not-found"},
		{"entry is git kind", mutResolveBody("git/http", "github-actions", "acme/demo", "refs/heads/fix/x"), 403, "entry-kind-mismatch"},
		{"repo outside", mutResolveBody("github/cozzy1141", "github-actions", "evil/repo", "refs/heads/feature-agent-test"), 403, "repo-or-ref-outside-policy"},
		{"repo case differs", mutResolveBody("github/cozzy1141", "github-actions", "Cozzy1141/helloworld-1", "refs/heads/feature-agent-test"), 403, "repo-or-ref-outside-policy"},
		{"repo trailing space", mutResolveBody("github/cozzy1141", "github-actions", "cozzy1141/helloworld-1 ", "refs/heads/feature-agent-test"), 403, "repo-or-ref-outside-policy"},
		{"repo empty", mutResolveBody("github/cozzy1141", "github-actions", "", "refs/heads/feature-agent-test"), 403, "repo-or-ref-outside-policy"},
		{"ref outside", mutResolveBody("github/cozzy1141", "github-actions", "cozzy1141/helloworld-1", "refs/heads/main"), 403, "repo-or-ref-outside-policy"},
		{"ref missing dash suffix", mutResolveBody("github/cozzy1141", "github-actions", "cozzy1141/helloworld-1", "refs/heads/feature-agent"), 403, "repo-or-ref-outside-policy"},
		{"ref is tag", mutResolveBody("github/cozzy1141", "github-actions", "cozzy1141/helloworld-1", "refs/tags/feature-agent-test"), 403, "repo-or-ref-outside-policy"},
		{"ref bare branch", mutResolveBody("github/cozzy1141", "github-actions", "cozzy1141/helloworld-1", "feature-agent-test"), 403, "repo-or-ref-outside-policy"},
		{"ref empty", mutResolveBody("github/cozzy1141", "github-actions", "cozzy1141/helloworld-1", ""), 403, "repo-or-ref-outside-policy"},
		{"both outside", mutResolveBody("github/cozzy1141", "github-actions", "evil/repo", "refs/heads/main"), 403, "repo-or-ref-outside-policy"},
	}
	for _, c := range cases {
		code, body, raw := mutPost(t, admin, "/v1/keystore/resolve", c.body)
		if code != c.code || body["ok"] != false || body["error"] != c.errID {
			t.Errorf("%s code=%d body=%v, want %d error=%q", c.label, code, body, c.code, c.errID)
		}
		if strings.Contains(raw, mutResolveSecret) || strings.Contains(raw, "git-fake-secret") {
			t.Errorf("%s leaked a secret: %s", c.label, raw)
		}
	}
	// Every deny audited exactly once with pinned fields; no allow rows;
	// use-count untouched by denies.
	events := mutAuditEvents(t, f)
	denies := mutEventsNamed(events, "key.resolve")
	if len(denies) != len(cases) {
		t.Fatalf("deny audit rows=%d want %d", len(denies), len(cases))
	}
	for i, c := range cases {
		ev := denies[i]
		if ev.Decision != "deny" || ev.Result != "denied" || ev.Code != c.errID || ev.Actor != "dash" {
			t.Errorf("case %s audit=%+v want code %q", c.label, ev, c.errID)
		}
	}
	// Spot-pin repo/ref coordinates on the repo-outside row (index 9).
	if denies[9].Entry != "github/cozzy1141" || denies[9].Kind != "github-actions" ||
		denies[9].Repo != "evil/repo" || denies[9].Ref != "refs/heads/feature-agent-test" {
		t.Fatalf("deny coordinates=%+v", denies[9])
	}
	if uses := mutEventsNamed(events, "key.use"); len(uses) != 0 {
		t.Fatalf("denies wrote key.use rows: %+v", uses)
	}
	entry, _ := f.ks.Get("github/cozzy1141")
	if entry.UseCount != 0 {
		t.Fatalf("UseCount=%d after denies, want 0", entry.UseCount)
	}
}

func TestMutResolveGlobPolicyAndMultiEntry(t *testing.T) {
	f, admin := mutResolveServer(t)
	in := mutActionsInput("github/glob")
	in.Policy = KeyPolicy{
		Repos: []string{"other/repo", "cozzy1141/helloworld-*"},
		Refs:  []string{"refs/heads/release-*", "refs/heads/feature-agent-*"},
	}
	f.put(in)
	allow := [][2]string{
		{"cozzy1141/helloworld-1", "refs/heads/feature-agent-test"},
		{"cozzy1141/helloworld-", "refs/heads/release-1"},  // glob empty suffix, second ref pattern
		{"other/repo", "refs/heads/feature-agent-x/y"},     // first repo pattern; * crosses /
		{"cozzy1141/helloworld-99", "refs/heads/release-"}, // both glob boundaries
	}
	for _, pair := range allow {
		code, body, _ := mutPost(t, admin, "/v1/keystore/resolve",
			mutResolveBody("github/glob", "github-actions", pair[0], pair[1]))
		if code != http.StatusOK || body["secret"] != mutResolveSecret {
			t.Errorf("allow %v code=%d body=%v", pair, code, body)
		}
	}
	deny := [][2]string{
		{"cozzy1141/helloworld", "refs/heads/feature-agent-test"}, // glob needs the dash
		{"other/helloworld-1", "refs/heads/feature-agent-test"},
		{"cozzy1141/helloworld-1", "refs/heads/feature-agent"}, // ref glob needs dash
		{"cozzy1141/helloworld-1", "refs/heads/release"},       // ref glob needs dash
	}
	for _, pair := range deny {
		code, body, _ := mutPost(t, admin, "/v1/keystore/resolve",
			mutResolveBody("github/glob", "github-actions", pair[0], pair[1]))
		if code != http.StatusForbidden || body["error"] != "repo-or-ref-outside-policy" {
			t.Errorf("deny %v code=%d body=%v", pair, code, body)
		}
	}
	entry, _ := f.ks.Get("github/glob")
	if entry.UseCount != int64(len(allow)) {
		t.Fatalf("UseCount=%d want %d (allows only)", entry.UseCount, len(allow))
	}
}

func TestMutResolveHandlerGuardsAndExpired(t *testing.T) {
	f, admin := mutResolveServer(t)
	f.put(mutActionsInput("github/cozzy1141"))
	// Wrong method: 405 exact, no audit row added.
	before := len(mutAuditEvents(t, f))
	rec := httptest.NewRecorder()
	admin.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/keystore/resolve", nil))
	if rec.Code != http.StatusMethodNotAllowed ||
		!strings.Contains(rec.Body.String(), `"method not allowed"`) {
		t.Fatalf("GET resolve code=%d body=%s", rec.Code, rec.Body.String())
	}
	// Bad JSON: 400 exact.
	code, body, _ := mutPost(t, admin, "/v1/keystore/resolve", `{oops`)
	if code != http.StatusBadRequest || body["ok"] != false || body["error"] != "bad json" {
		t.Fatalf("bad json code=%d body=%v", code, body)
	}
	if after := len(mutAuditEvents(t, f)); after != before {
		t.Fatalf("method/bad-json wrote audit rows: %d -> %d", before, after)
	}
	// Keys nil: handler itself 503s (route is unmounted then, call directly).
	rec = httptest.NewRecorder()
	(&Server{}).handleKeystoreResolve(rec,
		httptest.NewRequest(http.MethodPost, "/v1/keystore/resolve",
			strings.NewReader(mutResolveBody("github/cozzy1141", "github-actions", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"))))
	if rec.Code != http.StatusServiceUnavailable ||
		!strings.Contains(rec.Body.String(), `"keystore unavailable"`) {
		t.Fatalf("nil keys code=%d body=%s", rec.Code, rec.Body.String())
	}
	// Dispatch op stripped after storage: exact deny code.
	f.ks.mu.Lock()
	f.ks.recs["github/cozzy1141"].Policy.Ops = []string{"fetch"}
	f.ks.mu.Unlock()
	code, body, raw := mutPost(t, admin, "/v1/keystore/resolve",
		mutResolveBody("github/cozzy1141", "github-actions", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"))
	if code != http.StatusForbidden || body["error"] != "dispatch-op-not-allowed" ||
		strings.Contains(raw, mutResolveSecret) {
		t.Fatalf("no dispatch op code=%d body=%v", code, body)
	}
	f.ks.mu.Lock()
	f.ks.recs["github/cozzy1141"].Policy.Ops = []string{OpDispatch}
	f.ks.mu.Unlock()
	// Expired entry: in-policy resolve still 403, no secret, entry-expired
	// audit, no key.use.
	expired := mutActionsInput("github/expired")
	expired.ExpiresAt = time.Now().Add(-time.Hour)
	f.put(expired)
	code, body, raw = mutPost(t, admin, "/v1/keystore/resolve",
		mutResolveBody("github/expired", "github-actions", "cozzy1141/helloworld-1", "refs/heads/feature-agent-test"))
	if code != http.StatusForbidden || body["ok"] != false || strings.Contains(raw, mutResolveSecret) {
		t.Fatalf("expired code=%d body=%v", code, body)
	}
	events := mutAuditEvents(t, f)
	foundExpired := false
	for _, ev := range mutEventsNamed(events, "key.resolve") {
		if ev.Entry == "github/expired" && ev.Code == "entry-expired" && ev.Decision == "deny" {
			foundExpired = true
		}
	}
	if !foundExpired {
		t.Fatalf("no entry-expired audit row in %+v", events)
	}
	for _, ev := range mutEventsNamed(events, "key.use") {
		if ev.Entry == "github/expired" {
			t.Fatalf("expired entry got key.use allow row: %+v", ev)
		}
	}
}

func TestMutResolvePutValidationOverHTTP(t *testing.T) {
	_, admin := mutResolveServer(t)
	bad := []struct{ label, body, want string }{
		{"no repos", `{"actor":"admin","name":"github/a","kind":"github-actions","refs":["refs/heads/x"],"secret":"` + mutResolveSecret + `"}`, "needs repos+refs policy"},
		{"no refs", `{"actor":"admin","name":"github/b","kind":"github-actions","repos":["o/r"],"secret":"` + mutResolveSecret + `"}`, "needs repos+refs policy"},
		{"fetch op", `{"actor":"admin","name":"github/c","kind":"github-actions","ops":["fetch"],"repos":["o/r"],"refs":["refs/heads/x"],"secret":"` + mutResolveSecret + `"}`, "must be dispatch"},
		{"hosts", `{"actor":"admin","name":"github/d","kind":"github-actions","repos":["o/r"],"refs":["refs/heads/x"],"hosts":["api.github.com"],"secret":"` + mutResolveSecret + `"}`, "must not carry hosts/models"},
		{"models", `{"actor":"admin","name":"github/e","kind":"github-actions","repos":["o/r"],"refs":["refs/heads/x"],"models":["gpt-*"],"secret":"` + mutResolveSecret + `"}`, "must not carry hosts/models"},
	}
	for _, c := range bad {
		code, body, raw := mutPost(t, admin, "/v1/keystore/put", c.body)
		if code != http.StatusBadRequest || body["ok"] != false ||
			!strings.Contains(raw, c.want) || strings.Contains(raw, mutResolveSecret) {
			t.Errorf("%s put code=%d body=%s, want 400 containing %q", c.label, code, raw, c.want)
		}
	}
	// Valid put without ops: entry echoes defaulted [dispatch], no secret.
	code, body, raw := mutPost(t, admin, "/v1/keystore/put",
		`{"actor":"admin","name":"github/ok","kind":"github-actions","repos":["cozzy1141/helloworld-1"],"refs":["refs/heads/feature-agent-*"],"secret":"`+mutResolveSecret+`"}`)
	if code != http.StatusOK || body["ok"] != true || strings.Contains(raw, mutResolveSecret) {
		t.Fatalf("valid put code=%d body=%s", code, raw)
	}
	entry, _ := body["entry"].(map[string]any)
	policy, _ := entry["policy"].(map[string]any)
	ops, _ := policy["ops"].([]any)
	if entry["kind"] != "github-actions" || len(ops) != 1 || ops[0] != "dispatch" {
		t.Fatalf("put entry=%v", entry)
	}
}
