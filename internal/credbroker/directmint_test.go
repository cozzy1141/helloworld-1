package credbroker

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const testDirectKeyRef = "git/bridge-cred-direct"

type directMintFixture struct {
	t          *testing.T
	srv        *Server
	relay      *httptest.Server
	store      *Store
	audit      *AuditLog
	auditPath  string
	key        *rsa.PrivateKey
	keyB64     string
	upstream   *httptest.Server
	mu         sync.Mutex
	reqs       []directMintUpstreamReq
	respStatus int
	respBody   string
}

type directMintUpstreamReq struct {
	Path        string
	Auth        string
	Body        map[string]any
	RawBody     string
	ContentType string
}

func newDirectMintFixture(t *testing.T) *directMintFixture {
	t.Helper()
	dir := t.TempDir()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der := x509.MarshalPKCS1PrivateKey(key)
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: der})
	keyB64 := base64.StdEncoding.EncodeToString(pemBytes)

	master := make([]byte, KeyMasterBytes)
	if _, err := rand.Read(master); err != nil {
		t.Fatal(err)
	}
	auditPath := filepath.Join(dir, "audit.jsonl")
	audit, err := OpenAuditLog(auditPath)
	if err != nil {
		t.Fatal(err)
	}
	ks, err := OpenKeyStore("", master, audit)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ks.Put("admin", KeyInput{
		Name: testDirectKeyRef, Kind: KindGit, Username: "x-access-token",
		Upstream: "https://github.com",
		Policy:   KeyPolicy{Ops: []string{OpFetch, OpPush}, Repos: []string{"acme/demo"}},
		Secret:   keyB64,
	}, false); err != nil {
		t.Fatal(err)
	}
	store, err := OpenStore("")
	if err != nil {
		t.Fatal(err)
	}
	f := &directMintFixture{
		t: t, store: store, audit: audit, auditPath: auditPath,
		key: key, keyB64: keyB64, respStatus: http.StatusCreated,
	}
	f.upstream = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		f.mu.Lock()
		f.reqs = append(f.reqs, directMintUpstreamReq{
			Path: r.URL.Path, Auth: r.Header.Get("Authorization"), Body: body,
			RawBody: string(raw), ContentType: r.Header.Get("Content-Type"),
		})
		status, respBody := f.respStatus, f.respBody
		f.mu.Unlock()
		if respBody == "" {
			now := time.Now().UTC()
			respBody = `{"token":"ghs_minted_fixture_token_0123456789","expires_at":"` +
				now.Add(time.Hour).Format(time.RFC3339) + `"}`
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(respBody))
	}))
	t.Cleanup(f.upstream.Close)

	entry := Entry{Name: "git/github", Upstream: "https://github.com", Username: "x-access-token"}
	srv := NewServer(store, audit, map[string]Entry{"git/github": entry})
	srv.SetKeyStore(ks)
	if err := srv.EnableDirectMint(DirectMintConfig{
		AppID: "123456", InstallID: "789012", APIBase: f.upstream.URL,
	}); err != nil {
		t.Fatal(err)
	}
	f.srv = srv
	f.relay = httptest.NewServer(srv.DataHandler())
	t.Cleanup(f.relay.Close)
	return f
}

func (f *directMintFixture) issue(t *testing.T, ops []string) string {
	t.Helper()
	g := Grant{Entry: "git/github", Ops: ops, RefAllow: []string{"refs/heads/fix/*"}}
	token, _, err := f.store.Issue(IssueInput{
		Trace: "tr-direct", Lane: "lane-direct", Session: "sess-direct",
		Backend: "test", Lease: "lease-direct", Repo: "acme/demo.git",
		TTL: 30 * time.Minute, Grants: []Grant{g},
	})
	if err != nil {
		t.Fatal(err)
	}
	return token
}

func (f *directMintFixture) mint(token, body string) (int, map[string]any, string) {
	f.t.Helper()
	req, err := http.NewRequest(http.MethodPost, f.relay.URL+"/v1/git/mint", strings.NewReader(body))
	if err != nil {
		f.t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return resp.StatusCode, out, string(raw)
}

func (f *directMintFixture) requests() []directMintUpstreamReq {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]directMintUpstreamReq(nil), f.reqs...)
}

func TestDirectMintRouteDefaultOff(t *testing.T) {
	store, err := OpenStore("")
	if err != nil {
		t.Fatal(err)
	}
	audit, err := OpenAuditLog("")
	if err != nil {
		t.Fatal(err)
	}
	srv := NewServer(store, audit, map[string]Entry{"git/github": {Name: "git/github", Upstream: "https://github.com"}})
	relay := httptest.NewServer(srv.DataHandler())
	defer relay.Close()
	req, _ := http.NewRequest(http.MethodPost, relay.URL+"/v1/git/mint", strings.NewReader(`{"repo":"acme/demo","op":"fetch"}`))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("direct mint default-off status = %d, want 404", resp.StatusCode)
	}
}

func TestDirectMintFetchReadPushWriteSeparated(t *testing.T) {
	f := newDirectMintFixture(t)
	fetchTok := f.issue(t, []string{OpFetch})
	pushTok := f.issue(t, []string{OpPush})

	// Fetch capability mints a read-only, single-repository token.
	status, body, raw := f.mint(fetchTok, `{"repo":"acme/demo","op":"fetch"}`)
	if status != http.StatusOK {
		t.Fatalf("fetch mint status = %d body=%s", status, raw)
	}
	if body["token"] != "ghs_minted_fixture_token_0123456789" || body["op"] != "fetch" || body["repo"] != "acme/demo" {
		t.Fatalf("fetch mint response = %v", body)
	}
	if strings.Contains(raw, f.keyB64) || strings.Contains(raw, "PRIVATE KEY") {
		t.Fatal("mint response leaked the private key")
	}
	reqs := f.requests()
	if len(reqs) != 1 {
		t.Fatalf("upstream calls = %d, want 1", len(reqs))
	}
	up := reqs[0]
	if up.Path != "/app/installations/789012/access_tokens" {
		t.Fatalf("upstream path = %q", up.Path)
	}
	repos, _ := up.Body["repositories"].([]any)
	if len(repos) != 1 || repos[0] != "demo" {
		t.Fatalf("repositories = %v, want [demo]", up.Body["repositories"])
	}
	perms, _ := up.Body["permissions"].(map[string]any)
	if perms["contents"] != "read" || perms["metadata"] != "read" || len(perms) != 2 {
		t.Fatalf("fetch permissions = %v, want contents=read metadata=read", perms)
	}
	// JWT is RS256, short-lived (<=10m), and signed by the keystore key.
	parts := strings.Split(strings.TrimPrefix(up.Auth, "Bearer "), ".")
	if len(parts) != 3 {
		t.Fatalf("upstream auth is not a JWT: %q", up.Auth)
	}
	headRaw, _ := base64.RawURLEncoding.DecodeString(parts[0])
	payRaw, _ := base64.RawURLEncoding.DecodeString(parts[1])
	var head, pay map[string]any
	if err := json.Unmarshal(headRaw, &head); err != nil || head["alg"] != "RS256" {
		t.Fatalf("jwt header = %s (%v)", headRaw, err)
	}
	if err := json.Unmarshal(payRaw, &pay); err != nil {
		t.Fatalf("jwt payload: %v", err)
	}
	if pay["iss"] != "123456" && pay["iss"] != float64(123456) {
		t.Fatalf("jwt iss = %v, want app id", pay["iss"])
	}
	iat, _ := pay["iat"].(float64)
	exp, _ := pay["exp"].(float64)
	if iat == 0 || exp <= iat || exp-iat > 600 {
		t.Fatalf("jwt lifetime iat=%v exp=%v must be <=10m", iat, exp)
	}
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(&f.key.PublicKey, crypto.SHA256, sum[:], sig); err != nil {
		t.Fatalf("jwt signature: %v", err)
	}

	// A fetch capability cannot mint push write.
	status, body, _ = f.mint(fetchTok, `{"repo":"acme/demo","op":"push"}`)
	if status != http.StatusForbidden || body["code"] != string(CodeOpNotAuthorized) {
		t.Fatalf("fetch token push mint = %d %v, want 403 op-not-authorized", status, body)
	}
	if len(f.requests()) != 1 {
		t.Fatal("denied push mint still called the upstream")
	}

	// Push capability mints a write token; push token cannot mint fetch read.
	status, body, raw = f.mint(pushTok, `{"repo":"acme/demo","op":"push"}`)
	if status != http.StatusOK || body["token"] != "ghs_minted_fixture_token_0123456789" || body["op"] != "push" {
		t.Fatalf("push mint = %d %s", status, raw)
	}
	reqs = f.requests()
	if len(reqs) != 2 {
		t.Fatalf("upstream calls = %d, want 2", len(reqs))
	}
	perms, _ = reqs[1].Body["permissions"].(map[string]any)
	if perms["contents"] != "write" || perms["metadata"] != "read" || len(perms) != 2 {
		t.Fatalf("push permissions = %v, want contents=write metadata=read", perms)
	}
	repos, _ = reqs[1].Body["repositories"].([]any)
	if len(repos) != 1 || repos[0] != "demo" {
		t.Fatalf("push repositories = %v, want single repo [demo]", reqs[1].Body["repositories"])
	}
	status, body, _ = f.mint(pushTok, `{"repo":"acme/demo","op":"fetch"}`)
	if status != http.StatusForbidden || body["code"] != string(CodeOpNotAuthorized) {
		t.Fatalf("push token fetch mint = %d %v, want 403 op-not-authorized", status, body)
	}

	// Capability repo binding is enforced before minting.
	status, body, _ = f.mint(fetchTok, `{"repo":"acme/other","op":"fetch"}`)
	if status != http.StatusForbidden || body["code"] != string(CodeRepoNotAllowed) {
		t.Fatalf("wrong repo mint = %d %v, want 403 repo-not-allowed", status, body)
	}
	// No token -> 401, no upstream call.
	status, body, _ = f.mint("", `{"repo":"acme/demo","op":"fetch"}`)
	if status != http.StatusUnauthorized || body["code"] != string(CodeTokenMissing) {
		t.Fatalf("missing token mint = %d %v, want 401 token-missing", status, body)
	}
	// Bad method -> 405, bad op -> 400.
	req, _ := http.NewRequest(http.MethodGet, f.relay.URL+"/v1/git/mint", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET mint status = %d, want 405", resp.StatusCode)
	}
	status, body, _ = f.mint(fetchTok, `{"repo":"acme/demo","op":"admin"}`)
	if status != http.StatusBadRequest || body["code"] != string(CodeBadRequest) {
		t.Fatalf("bad op mint = %d %v, want 400 bad-request", status, body)
	}
	if len(f.requests()) != 2 {
		t.Fatalf("denied requests reached upstream: %d calls", len(f.requests()))
	}

	// Audit and response never contain the key, capability token, or minted token.
	rawAudit, err := os.ReadFile(f.auditPath)
	if err != nil {
		t.Fatal(err)
	}
	audit := string(rawAudit)
	if strings.Contains(audit, f.keyB64) || strings.Contains(audit, "PRIVATE KEY") ||
		strings.Contains(audit, fetchTok) || strings.Contains(audit, pushTok) ||
		strings.Contains(audit, "ghs_minted_fixture_token_0123456789") {
		t.Fatalf("audit log leaked a secret: %s", audit)
	}
	if !strings.Contains(audit, `"event":"use.git.mint"`) {
		t.Fatalf("audit log missing mint event: %s", audit)
	}
}

func TestDirectMintUpstreamFailureDoesNotLeakSecrets(t *testing.T) {
	f := newDirectMintFixture(t)
	const upstreamLeak = "ghs_upstream_error_body_secret_0123456789"
	f.mu.Lock()
	f.respStatus = http.StatusInternalServerError
	f.respBody = `{"message":"boom ` + upstreamLeak + `"}`
	f.mu.Unlock()
	tok := f.issue(t, []string{OpFetch})
	status, body, raw := f.mint(tok, `{"repo":"acme/demo","op":"fetch"}`)
	if status != http.StatusBadGateway || body["code"] != string(CodeUpstreamError) {
		t.Fatalf("upstream failure = %d %s, want 502 upstream-error", status, raw)
	}
	if strings.Contains(raw, upstreamLeak) || strings.Contains(raw, f.keyB64) || strings.Contains(raw, "PRIVATE KEY") {
		t.Fatalf("failure response leaked secret: %s", raw)
	}
	auditRaw, _ := os.ReadFile(f.auditPath)
	audit := string(auditRaw)
	if strings.Contains(audit, upstreamLeak) || strings.Contains(audit, f.keyB64) ||
		strings.Contains(audit, "PRIVATE KEY") || strings.Contains(audit, tok) {
		t.Fatalf("audit leaked secret on failure: %s", audit)
	}
}

func TestDirectMintConfigDefaultOffAndValidation(t *testing.T) {
	var cfg Config
	raw, _ := json.Marshal(cfg)
	if bytes.Contains(raw, []byte("direct_mint")) {
		t.Fatalf("zero config unexpectedly serializes direct_mint: %s", raw)
	}
	var parsed Config
	if err := json.Unmarshal([]byte(`{}`), &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.DirectMint {
		t.Fatal("direct_mint must default to false")
	}
	if err := (&Config{DirectMint: true}).Validate(); err == nil {
		t.Fatal("direct_mint without keystore/app id/install id must fail validation")
	}
}
