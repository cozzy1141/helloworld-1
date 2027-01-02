package dash

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// then_hash=cb084ab7: gap tests for loginflow-dash-embed S2/S3/S4/S6/S7/S8.

type gapVaultPut struct {
	mu      sync.Mutex
	calls   []string
	secrets map[string]string
}

func newGapVaultPut() *gapVaultPut {
	return &gapVaultPut{secrets: map[string]string{}}
}

func (v *gapVaultPut) put(ctx context.Context, name, username, secret string, hosts []string) (string, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.calls = append(v.calls, name)
	v.secrets[name] = secret
	return "cred://" + name, nil
}

func (v *gapVaultPut) secret(name string) string {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.secrets[name]
}

func (v *gapVaultPut) count() int {
	v.mu.Lock()
	defer v.mu.Unlock()
	return len(v.calls)
}

type gapDeleteLog struct {
	mu    sync.Mutex
	names []string
}

func (d *gapDeleteLog) add(name string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.names = append(d.names, name)
}

func (d *gapDeleteLog) has(name string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, n := range d.names {
		if n == name {
			return true
		}
	}
	return false
}

func gapAdminStore(t *testing.T, dir string) (*AdminStore, string) {
	t.Helper()
	audit := filepath.Join(dir, "audit.jsonl")
	st, err := NewAdminStore(filepath.Join(dir, "admins.json"), audit, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertUser("admin", "apw", RoleAdmin); err != nil {
		t.Fatal(err)
	}
	return st, audit
}

func gapRegistryAccounts(t *testing.T, h http.Handler) []map[string]any {
	t.Helper()
	w := doReq(h, "GET", "/api/loginflow/accounts", "admin", "apw", "")
	if w.Code != http.StatusOK {
		t.Fatalf("list status=%d body=%s", w.Code, w.Body.String())
	}
	var out struct {
		OK       bool             `json:"ok"`
		Accounts []map[string]any `json:"accounts"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("list decode: %v body=%s", err, w.Body.String())
	}
	return out.Accounts
}

func assertNoFileContains(t *testing.T, root, needle string) {
	t.Helper()
	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		b, rerr := os.ReadFile(path)
		if rerr != nil {
			return rerr
		}
		if strings.Contains(string(b), needle) {
			t.Errorf("file %s leaked %q", path, needle)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", root, err)
	}
}

// S2 then_hash=cb084ab7: paste with only .muse.ai (missing .meta.com) must
// fail at the domain step, name meta.com, and persist nothing (no vault put,
// no daemon inject, no registry row, no cookie in any log/response).
func TestGapLoginFlowDashMissingMetaDomainRejected(t *testing.T) {
	dir := t.TempDir()
	st, _ := gapAdminStore(t, dir)
	muse := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true,"user":{"email":"should-not-add@example.com"},"quota_percent":42}`))
	}))
	defer muse.Close()
	var daemonCalls int
	var mu sync.Mutex
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		daemonCalls++
		mu.Unlock()
		_, _ = w.Write([]byte(`{"ok":true,"auth_state":"online","quota_percent":42}`))
	}))
	defer daemon.Close()
	vault := newGapVaultPut()
	regPath := filepath.Join(dir, "loginflow-accounts.json")
	c := New(loadRouter(t, ""), Config{AdminStore: st,
		LoginFlowAccountsPath: regPath, LoginFlowDaemonURL: daemon.URL,
		LoginFlowMuseOrigin:  muse.URL,
		LoginFlowVaultPut:    vault.put,
		LoginFlowVaultDelete: func(ctx context.Context, name string) error { return nil },
	})
	h := c.Handler("")
	const fakeCookie = "FAKE_COOKIE_S2_DASH_MISSING_META"
	body, _ := json.Marshal(map[string]any{"provider": "muse", "channel": "paste",
		"paste": `[{"name":"sess","value":"` + fakeCookie + `","domain":".muse.ai"}]`})
	w := doReq(h, "POST", "/api/loginflow/accounts", "admin", "apw", string(body))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("missing meta domain status=%d body=%s want 400", w.Code, w.Body.String())
	}
	resp := w.Body.String()
	if !strings.Contains(resp, `"step":"domain"`) {
		t.Fatalf("missing step=domain: %s", resp)
	}
	if !strings.Contains(resp, "meta.com") {
		t.Fatalf("error must name missing meta.com: %s", resp)
	}
	if strings.Contains(resp, fakeCookie) {
		t.Fatalf("response leaked cookie: %s", resp)
	}
	if vault.count() != 0 {
		t.Fatalf("vault put called %d times for rejected paste", vault.count())
	}
	mu.Lock()
	gotDaemon := daemonCalls
	mu.Unlock()
	if gotDaemon != 0 {
		t.Fatalf("daemon called %d times for rejected paste", gotDaemon)
	}
	if len(gapRegistryAccounts(t, h)) != 0 {
		t.Fatalf("rejected paste persisted an account")
	}
	if _, err := os.Stat(regPath); !os.IsNotExist(err) {
		raw, _ := os.ReadFile(regPath)
		if strings.TrimSpace(string(raw)) != "" && strings.TrimSpace(string(raw)) != "[]" {
			t.Fatalf("registry must stay absent/empty: %s", raw)
		}
	}
	assertNoFileContains(t, dir, fakeCookie)
}

// S7 then_hash=cb084ab7: a cookie that validates once but fails canary/auth
// (expired/revoked) must be marked needs_auth (not stay online / fake alive),
// keep the row for re-paste, and rotating the cookie by re-pasting the same
// email must overwrite the same vault entry/account and restore online+canary
// pass with no plaintext cookie in registry, audit, or daemon requests.
func TestGapLoginFlowExpiredMarksNeedsAuthAndRotateRecovers(t *testing.T) {
	dir := t.TempDir()
	st, audit := gapAdminStore(t, dir)
	muse := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true,"user":{"email":"rotate@example.com"},"quota_percent":42}`))
	}))
	defer muse.Close()
	var canaryMu sync.Mutex
	canaryOK := false
	var daemonBodies []string
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		canaryMu.Lock()
		daemonBodies = append(daemonBodies, r.Method+" "+r.URL.Path+" "+string(b))
		okNow := canaryOK
		canaryMu.Unlock()
		switch {
		case r.URL.Path == "/accounts" && r.Method == http.MethodPost:
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.URL.Path == "/canary":
			if !okNow {
				w.WriteHeader(http.StatusBadGateway)
				_, _ = w.Write([]byte(`{"ok":false,"error":"needs_auth"}`))
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"auth_state":"online","quota_percent":55,"quota_text":"55%"}`))
		case r.Method == http.MethodDelete:
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			_, _ = w.Write([]byte(`{"accounts":[]}`))
		}
	}))
	defer daemon.Close()
	vault := newGapVaultPut()
	regPath := filepath.Join(dir, "loginflow-accounts.json")
	c := New(loadRouter(t, ""), Config{AdminStore: st,
		LoginFlowAccountsPath: regPath, LoginFlowDaemonURL: daemon.URL,
		LoginFlowMuseOrigin:  muse.URL,
		LoginFlowVaultPut:    vault.put,
		LoginFlowVaultDelete: func(ctx context.Context, name string) error { return nil },
	})
	h := c.Handler("")
	const oldCookie = "FAKE_COOKIE_S7_ROTATE_OLD"
	const newCookie = "FAKE_COOKIE_S7_ROTATE_NEW"
	post := func(cookie string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]any{"provider": "muse", "channel": "paste",
			"paste": `[{"name":"sess","value":"` + cookie + `","domain":".muse.ai"},{"name":"m","value":"FAKE_META_S7","domain":".meta.com"}]`})
		return doReq(h, "POST", "/api/loginflow/accounts", "admin", "apw", string(body))
	}
	w := post(oldCookie)
	if w.Code != http.StatusBadGateway || !strings.Contains(w.Body.String(), `"step":"canary"`) {
		t.Fatalf("canary auth failure status=%d body=%s want 502 step=canary", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), oldCookie) {
		t.Fatalf("canary failure response leaked cookie: %s", w.Body.String())
	}
	accounts := gapRegistryAccounts(t, h)
	if len(accounts) != 1 {
		t.Fatalf("canary auth failure must keep row for re-paste, got %v", accounts)
	}
	if got := accounts[0]["auth_state"]; got != "needs_auth" {
		t.Fatalf("expired/revoked cookie auth_state=%v want needs_auth (not fake online)", got)
	}
	if got := accounts[0]["canary"]; got == "pass" {
		t.Fatalf("expired/revoked cookie must not show canary pass: %v", accounts[0])
	}
	firstID, _ := accounts[0]["id"].(string)
	firstRef, _ := accounts[0]["cred_ref"].(string)
	if firstID == "" || !strings.HasPrefix(firstRef, "cred://login/muse/") {
		t.Fatalf("bad row id=%q ref=%q", firstID, firstRef)
	}
	assertNoFileContains(t, dir, oldCookie)

	canaryMu.Lock()
	canaryOK = true
	canaryMu.Unlock()
	w = post(newCookie)
	if w.Code != http.StatusOK {
		t.Fatalf("rotate re-paste status=%d body=%s want 200", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), newCookie) {
		t.Fatalf("rotate response leaked cookie: %s", w.Body.String())
	}
	accounts = gapRegistryAccounts(t, h)
	if len(accounts) != 1 {
		t.Fatalf("rotate must overwrite same account, got %v", accounts)
	}
	if accounts[0]["id"] != firstID {
		t.Fatalf("rotate changed account id %v -> %v", firstID, accounts[0]["id"])
	}
	if accounts[0]["auth_state"] != "online" || accounts[0]["canary"] != "pass" {
		t.Fatalf("rotated account not restored online/pass: %v", accounts[0])
	}
	if accounts[0]["quota_percent"] != float64(55) {
		t.Fatalf("rotated quota not refreshed from canary: %v", accounts[0])
	}
	internalName := strings.TrimPrefix(firstRef, "cred://")
	if got := vault.secret(internalName); !strings.Contains(got, newCookie) || strings.Contains(got, oldCookie) {
		t.Fatalf("vault rotation did not overwrite same entry %q (hasNew=%v hasOld=%v)",
			internalName, strings.Contains(got, newCookie), strings.Contains(got, oldCookie))
	}
	if vault.count() != 2 {
		t.Fatalf("expected 2 vault puts (add + rotate), got %d", vault.count())
	}
	assertNoFileContains(t, dir, oldCookie)
	assertNoFileContains(t, dir, newCookie)
	canaryMu.Lock()
	joined := strings.Join(daemonBodies, "\n")
	canaryMu.Unlock()
	if strings.Contains(joined, "FAKE_COOKIE") || strings.Contains(joined, "FAKE_META") {
		t.Fatalf("daemon request leaked cookie plaintext: %s", joined)
	}
	if !strings.Contains(joined, "cred_ref") {
		t.Fatalf("daemon must receive cred_ref: %s", joined)
	}
	if _, err := os.Stat(audit); err != nil {
		t.Fatalf("audit log missing: %v", err)
	}
}

// S7 then_hash=cb084ab7: removing an account clears vault + daemon + registry
// with no residue; if daemon delete cannot be confirmed (network error), dash
// must not silently forget the registry row.
func TestGapLoginFlowDeleteLifecycleNoResidue(t *testing.T) {
	dir := t.TempDir()
	st, _ := gapAdminStore(t, dir)
	muse := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		email := "a@example.com"
		if strings.Contains(r.Header.Get("Cookie"), "USER_B") {
			email = "b@example.com"
		}
		_, _ = w.Write([]byte(`{"ok":true,"user":{"email":"` + email + `"},"quota_percent":42}`))
	}))
	defer muse.Close()
	var daemonMu sync.Mutex
	var daemonOps []string
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		daemonMu.Lock()
		daemonOps = append(daemonOps, r.Method+" "+r.URL.Path+" "+string(b))
		daemonMu.Unlock()
		switch {
		case r.URL.Path == "/accounts" && r.Method == http.MethodPost:
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.URL.Path == "/canary":
			_, _ = w.Write([]byte(`{"ok":true,"auth_state":"online","quota_percent":42}`))
		case r.Method == http.MethodDelete:
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			_, _ = w.Write([]byte(`{"accounts":[]}`))
		}
	}))
	vault := newGapVaultPut()
	deletes := &gapDeleteLog{}
	regPath := filepath.Join(dir, "loginflow-accounts.json")
	c := New(loadRouter(t, ""), Config{AdminStore: st,
		LoginFlowAccountsPath: regPath, LoginFlowDaemonURL: daemon.URL,
		LoginFlowMuseOrigin:  muse.URL,
		LoginFlowVaultPut:    vault.put,
		LoginFlowVaultDelete: func(ctx context.Context, name string) error { deletes.add(name); return nil },
	})
	h := c.Handler("")
	const cookieA = "FAKE_COOKIE_S7_DELETE_USER_A"
	const cookieB = "FAKE_COOKIE_S7_DELETE_USER_B"
	add := func(sess string) map[string]any {
		body, _ := json.Marshal(map[string]any{"provider": "muse", "channel": "paste",
			"paste": `[{"name":"sess","value":"` + sess + `","domain":".muse.ai"},{"name":"m","value":"FAKE_META_S7","domain":".meta.com"}]`})
		w := doReq(h, "POST", "/api/loginflow/accounts", "admin", "apw", string(body))
		if w.Code != http.StatusOK {
			t.Fatalf("add %s status=%d body=%s", sess, w.Code, w.Body.String())
		}
		var out struct {
			Account map[string]any `json:"account"`
		}
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return out.Account
	}
	acctA := add(cookieA)
	acctB := add(cookieB)
	idA, _ := acctA["id"].(string)
	idB, _ := acctB["id"].(string)
	refA, _ := acctA["cred_ref"].(string)
	refB, _ := acctB["cred_ref"].(string)
	if idA == "" || idB == "" || idA == idB || !strings.HasPrefix(refA, "cred://") || !strings.HasPrefix(refB, "cred://") {
		t.Fatalf("bad add results A=%v B=%v", acctA, acctB)
	}
	w := doReq(h, "DELETE", "/api/loginflow/accounts/"+idA, "admin", "apw", "")
	if w.Code != http.StatusOK {
		t.Fatalf("delete A status=%d body=%s", w.Code, w.Body.String())
	}
	if !deletes.has(strings.TrimPrefix(refA, "cred://")) {
		t.Fatalf("vault delete missing internal name %q, got %v", strings.TrimPrefix(refA, "cred://"), deletes.names)
	}
	daemonMu.Lock()
	ops := strings.Join(daemonOps, "\n")
	daemonMu.Unlock()
	if !strings.Contains(ops, "DELETE /accounts/"+idA) {
		t.Fatalf("daemon delete not called for %s: %s", idA, ops)
	}
	accounts := gapRegistryAccounts(t, h)
	if len(accounts) != 1 || accounts[0]["id"] != idB {
		t.Fatalf("after delete A registry=%v want only %s", accounts, idB)
	}
	raw, _ := os.ReadFile(regPath)
	if strings.Contains(string(raw), idA) || strings.Contains(string(raw), "FAKE_COOKIE") {
		t.Fatalf("registry retained deleted row or plaintext: %s", raw)
	}
	assertNoFileContains(t, dir, cookieA)
	assertNoFileContains(t, dir, cookieB)

	// B: daemon unreachable during delete must fail and retain B's registry
	// row instead of silently leaving a daemon-side orphan.
	daemon.Close()
	w = doReq(h, "DELETE", "/api/loginflow/accounts/"+idB, "admin", "apw", "")
	if w.Code == http.StatusOK {
		t.Fatalf("delete B with unreachable daemon returned 200: %s", w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"step":"inject"`) {
		t.Fatalf("delete B failure must carry step=inject: %s", w.Body.String())
	}
	accounts = gapRegistryAccounts(t, h)
	if len(accounts) != 1 || accounts[0]["id"] != idB {
		t.Fatalf("daemon delete failure must keep registry row %s, got %v", idB, accounts)
	}
	if !strings.Contains(refB, "login/muse/") {
		t.Fatalf("unexpected refB=%q", refB)
	}
}

// S3 then_hash=cb084ab7: format/expired/validate failures report their step
// and never echo the cookie or write it to any log/audit/registry file.
func TestGapLoginFlowFailuresNeverLogCookie(t *testing.T) {
	dir := t.TempDir()
	st, audit := gapAdminStore(t, dir)
	muse := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer muse.Close()
	var daemonCalls int
	var mu sync.Mutex
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		daemonCalls++
		mu.Unlock()
		_, _ = w.Write([]byte(`{"ok":true,"auth_state":"online"}`))
	}))
	defer daemon.Close()
	vault := newGapVaultPut()
	regPath := filepath.Join(dir, "loginflow-accounts.json")
	c := New(loadRouter(t, ""), Config{AdminStore: st,
		LoginFlowAccountsPath: regPath, LoginFlowDaemonURL: daemon.URL,
		LoginFlowMuseOrigin:  muse.URL,
		LoginFlowVaultPut:    vault.put,
		LoginFlowVaultDelete: func(ctx context.Context, name string) error { return nil },
	})
	h := c.Handler("")
	cases := []struct {
		name string
		raw  string
		step string
	}{
		{"format", "FAKE_COOKIE_S3_BAD_FORMAT without equals", "format"},
		{"expired", `[{"name":"sess","value":"FAKE_COOKIE_S3_EXPIRED","domain":".muse.ai","expirationDate":1000}]`, "expired"},
		{"validate", "Cookie: sess=FAKE_COOKIE_S3_VALIDATE_401; m=FAKE_META_S3", "validate"},
	}
	for _, tc := range cases {
		body, _ := json.Marshal(map[string]any{"provider": "muse", "channel": "paste", "paste": tc.raw})
		w := doReq(h, "POST", "/api/loginflow/accounts", "admin", "apw", string(body))
		if w.Code != http.StatusBadRequest {
			t.Fatalf("%s status=%d body=%s want 400", tc.name, w.Code, w.Body.String())
		}
		resp := w.Body.String()
		if !strings.Contains(resp, `"step":"`+tc.step+`"`) {
			t.Fatalf("%s missing step=%s: %s", tc.name, tc.step, resp)
		}
		if strings.Contains(resp, "FAKE_COOKIE") || strings.Contains(resp, "FAKE_META") {
			t.Fatalf("%s response leaked cookie: %s", tc.name, resp)
		}
	}
	if vault.count() != 0 {
		t.Fatalf("failed captures must not write vault, got %d puts", vault.count())
	}
	mu.Lock()
	gotDaemon := daemonCalls
	mu.Unlock()
	if gotDaemon != 0 {
		t.Fatalf("failed captures must not call daemon, got %d", gotDaemon)
	}
	if len(gapRegistryAccounts(t, h)) != 0 {
		t.Fatalf("failed captures must not persist account")
	}
	for _, marker := range []string{"FAKE_COOKIE", "FAKE_META"} {
		assertNoFileContains(t, dir, marker)
	}
	ab, err := os.ReadFile(audit)
	if err != nil {
		t.Fatalf("audit read: %v", err)
	}
	if !strings.Contains(string(ab), "loginflow.add") {
		t.Fatalf("audit missing loginflow.add failures: %s", ab)
	}
}

// S4 then_hash=cb084ab7: the migration script posts each legacy plaintext
// cookie_header into dash LoginFlow once and rewrites accounts.json as a
// 0600 ref-only file, erasing cookie_header and never printing the cookie.
func TestGapLoginFlowMigrateAccountsErasesPlaintext(t *testing.T) {
	dir := t.TempDir()
	const fakeA = "FAKE_COOKIE_S4_MIGRATE_A"
	const fakeB = "FAKE_META_S4_MIGRATE_B"
	var gotPaste string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/loginflow/accounts" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Provider string `json:"provider"`
			Channel  string `json:"channel"`
			Paste    string `json:"paste"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		gotPaste = req.Paste
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"account":{"id":"muse-migrated123","email":"migrated@example.com","cred_ref":"cred://login/muse/migrated123","auth_state":"online","canary":"pass"}}`))
	}))
	defer srv.Close()
	path := filepath.Join(dir, "accounts.json")
	initial := `[{"uuid":"old-uuid","alias":"old@example.com","cookie_header":"sess=` + fakeA + `; m=` + fakeB + `","auth_state":"online","quota_percent":42}]`
	if err := os.WriteFile(path, []byte(initial), 0o644); err != nil {
		t.Fatal(err)
	}
	script, err := filepath.Abs(filepath.Join("..", "..", "scripts", "loginflow", "migrate_accounts.py"))
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("python3", script, path)
	cmd.Env = append(os.Environ(),
		"DASH_URL="+srv.URL,
		"DASH_USER=admin",
		"DASH_PASS=fake-gap-pass",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("migrate script failed: %v\n%s", err, out)
	}
	if strings.Contains(string(out), fakeA) || strings.Contains(string(out), fakeB) {
		t.Fatalf("migrate output leaked cookie: %s", out)
	}
	if !strings.Contains(gotPaste, fakeA) || !strings.Contains(gotPaste, fakeB) {
		t.Fatalf("migrate did not post legacy cookie to dash LoginFlow; paste=%q", gotPaste)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "cookie_header") || strings.Contains(string(raw), fakeA) || strings.Contains(string(raw), fakeB) {
		t.Fatalf("migrated accounts.json still has plaintext cookie: %s", raw)
	}
	if !strings.Contains(string(raw), "cred://login/muse/migrated123") {
		t.Fatalf("migrated accounts.json missing cred_ref: %s", raw)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("migrated accounts.json mode=%o want 600", st.Mode().Perm())
	}
	var rows map[string]map[string]any
	if err := json.Unmarshal(raw, &rows); err != nil {
		t.Fatalf("migrated accounts.json decode: %v raw=%s", err, raw)
	}
	if len(rows) != 1 {
		t.Fatalf("migrated rows=%v want 1", rows)
	}
	for _, row := range rows {
		if _, ok := row["cookie_header"]; ok {
			t.Fatalf("migrated row still has cookie_header: %v", row)
		}
		if row["cred_ref"] != "cred://login/muse/migrated123" {
			t.Fatalf("migrated row cred_ref=%v", row["cred_ref"])
		}
	}
}

func extractLoginFlowJS(t *testing.T) string {
	t.Helper()
	start := strings.Index(Page, "function lfNotice(")
	end := strings.Index(Page, "if($('#loginflowReload'))")
	if start < 0 || end < 0 || end <= start {
		t.Fatalf("Page missing loginflow script block start=%d end=%d", start, end)
	}
	return Page[start:end]
}

func runLoginFlowNode(t *testing.T, script string) string {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("node required for LoginFlow UI behavior test: %v", err)
	}
	preamble := `
const noticeEl={className:'',textContent:'',hidden:true};
const cardsEl={innerHTML:'', querySelectorAll(){return [];}};
const subEl={textContent:''};
const pasteEl={value:''};
const addBtn={disabled:false};
const bookmarkEl={href:''};
const elems={'#lfNotice':noticeEl,'#lfCards':cardsEl,'#loginflowsub':subEl,'#lfPaste':pasteEl,'#lfAddBtn':addBtn,'#lfBookmarklet':bookmarkEl};
function $(sel){return elems[sel]||null;}
function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
`
	path := filepath.Join(t.TempDir(), "loginflow_ui_test.js")
	if err := os.WriteFile(path, []byte(preamble+"\n"+extractLoginFlowJS(t)+"\n"+script), 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(node, path).CombinedOutput()
	if err != nil {
		t.Fatalf("node loginflow UI script failed: %v\n%s", err, out)
	}
	return strings.TrimSpace(string(out))
}

// S6 then_hash=cb084ab7: the dash account card shows masked email, quota,
// auth_state and canary status, never full email or cookie plaintext.
func TestGapLoginFlowPresentationMasksEmail(t *testing.T) {
	script := `
const shown={id:'muse-0123456789ab',email:'alice@example.com',auth_state:'online',quota_percent:42,quota_text:'42%',canary:'pass',cred_ref:'cred://login/muse/abc123',cookie:'FAKE_COOKIE_S6_NEVER_SHOW'};
renderLoginFlow([shown]);
console.log(JSON.stringify({html:cardsEl.innerHTML,sub:subEl.textContent}));
`
	out := runLoginFlowNode(t, script)
	var got struct {
		HTML string `json:"html"`
		Sub  string `json:"sub"`
	}
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("decode node output: %v out=%s", err, out)
	}
	if strings.Contains(got.HTML, "alice@example.com") {
		t.Fatalf("card must mask email, displayed full address: %s", got.HTML)
	}
	if !strings.Contains(got.HTML, "@example.com") {
		t.Fatalf("masked email must keep recognizable domain: %s", got.HTML)
	}
	if !strings.Contains(got.HTML, "*") && !strings.Contains(got.HTML, "…") && !strings.Contains(got.HTML, "•") {
		t.Fatalf("card must visibly mask email local part: %s", got.HTML)
	}
	for _, want := range []string{"42%", "online", "canary 通过", "cred://login/muse/abc123"} {
		if !strings.Contains(got.HTML, want) {
			t.Fatalf("card missing %q: %s", want, got.HTML)
		}
	}
	if strings.Contains(got.HTML, "FAKE_COOKIE_S6_NEVER_SHOW") {
		t.Fatalf("card leaked cookie: %s", got.HTML)
	}
	if !strings.Contains(got.Sub, "1") {
		t.Fatalf("subtitle should show account count: %q", got.Sub)
	}
}

// S8 then_hash=cb084ab7: empty state is neutral (no Error red); a real
// validation/canary failure is red, includes the failed step, and stays
// visible even when the failed account row is kept/rendered.
// S8 then_hash=cb084ab7: empty state is neutral (no Error red); a real
// validation/canary failure is red, includes the failed step, and stays
// visible even when the failed account row is kept/rendered.
func TestGapLoginFlowPresentationFailureKeepsRedStep(t *testing.T) {
	script := `
let gapMode='failure';
const gapAccount={id:'muse-0123456789ab',email:'a***@example.com',auth_state:'needs_auth',quota_percent:42,quota_text:'42%',canary:'unknown',cred_ref:'cred://login/muse/abc'};
function actFetch(method,url,body){
  if(method==='POST'&&url==='api/loginflow/accounts'){
    if(gapMode==='failure') return Promise.resolve({ok:false,status:502,v:{ok:false,step:'canary',error:'canary 未通过：needs_auth',account:gapAccount,accounts:[gapAccount]}});
    return Promise.resolve({ok:true,status:200,v:{ok:true,account:gapAccount,accounts:[gapAccount]}});
  }
  if(method==='GET'&&url==='api/loginflow/accounts'){
    return Promise.resolve({ok:true,status:200,v:{ok:true,accounts:[gapAccount]}});
  }
  return Promise.resolve({ok:true,status:200,v:{ok:true,accounts:[]}});
}
function confirm(){return true;}
(async function(){
  renderLoginFlow([]);
  const empty={html:cardsEl.innerHTML,noticeHidden:noticeEl.hidden,noticeClass:noticeEl.className};
  pasteEl.value='FAKE_COOKIE_S8_NODE';
  gapMode='failure';
  await lfAdd();
  const after={hidden:noticeEl.hidden,className:noticeEl.className,text:noticeEl.textContent,cards:cardsEl.innerHTML,paste:pasteEl.value};
  console.log(JSON.stringify({empty:empty,after:after}));
})();
`
	out := runLoginFlowNode(t, script)
	var got struct {
		Empty struct {
			HTML         string `json:"html"`
			NoticeHidden bool   `json:"noticeHidden"`
			NoticeClass  string `json:"noticeClass"`
		} `json:"empty"`
		After struct {
			Hidden    bool   `json:"hidden"`
			ClassName string `json:"className"`
			Text      string `json:"text"`
			Cards     string `json:"cards"`
			Paste     string `json:"paste"`
		} `json:"after"`
	}
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("decode node output: %v out=%s", err, out)
	}
	if !strings.Contains(got.Empty.HTML, "尚无登录账号") {
		t.Fatalf("empty state missing neutral text: %s", got.Empty.HTML)
	}
	for _, bad := range []string{"Error", "错误", "danger"} {
		if strings.Contains(got.Empty.HTML, bad) || strings.Contains(got.Empty.NoticeClass, bad) {
			t.Fatalf("empty state must not be red/%s: html=%s class=%q", bad, got.Empty.HTML, got.Empty.NoticeClass)
		}
	}
	if got.After.Paste != "" {
		t.Fatalf("paste box not cleared after submit: %q", got.After.Paste)
	}
	if got.After.Hidden {
		t.Fatalf("real failure notice was cleared/hidden after retaining account row; text=%q cards=%s", got.After.Text, got.After.Cards)
	}
	if !strings.Contains(got.After.ClassName, "danger") {
		t.Fatalf("real failure notice must be red (danger), got class=%q", got.After.ClassName)
	}
	if !strings.Contains(got.After.Text, "[canary]") || !strings.Contains(got.After.Text, "needs_auth") {
		t.Fatalf("failure notice must include failed step and reason, got %q", got.After.Text)
	}
	if !strings.Contains(got.After.Cards, "muse-0123456789ab") {
		t.Fatalf("failed account row should stay visible, cards=%s", got.After.Cards)
	}
}
