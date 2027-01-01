package credbroker

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Decision A (2027-01-01): broker 0600 admin socket gains a resolve endpoint
// whitelisted to kind=github-actions with repo/ref policy; other kinds and
// out-of-policy targets are denied, data plane never mounts it.
func TestKeystoreResolveGitHubActionsOnly(t *testing.T) {
	f := newKeyFixture(t)
	st, err := OpenStore("")
	if err != nil {
		t.Fatal(err)
	}
	srv := NewServer(st, f.ks.audit, nil)
	srv.SetKeyStore(f.ks)
	admin := srv.AdminHandler()
	post := func(h http.Handler, path, body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(rec, req)
		return rec
	}
	secret := "actions-token-value"
	rec := post(admin, "/v1/keystore/put", `{"actor":"admin","name":"github/cozzy1141","kind":"github-actions","ops":["dispatch"],"repos":["cozzy1141/helloworld-1"],"refs":["refs/heads/feature-agent-*"],"secret":"`+secret+`"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("put github-actions status=%d body=%s", rec.Code, rec.Body.String())
	}
	// in-policy resolve returns the value on the admin socket only
	rec = post(admin, "/v1/keystore/resolve", `{"actor":"dash","name":"github/cozzy1141","kind":"github-actions","repo":"cozzy1141/helloworld-1","ref":"refs/heads/feature-agent-test"}`)
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(secret)) {
		t.Fatalf("resolve status=%d body=%s", rec.Code, rec.Body.String())
	}
	// out-of-policy repo denied, no value
	rec = post(admin, "/v1/keystore/resolve", `{"actor":"dash","name":"github/cozzy1141","kind":"github-actions","repo":"evil/repo","ref":"refs/heads/feature-agent-test"}`)
	if rec.Code == http.StatusOK || bytes.Contains(rec.Body.Bytes(), []byte(secret)) {
		t.Fatalf("out-of-policy resolve status=%d body=%s", rec.Code, rec.Body.String())
	}
	// git-kind entry can never be resolved through this endpoint
	rec = post(admin, "/v1/keystore/put", `{"actor":"admin","name":"git/http","kind":"git","ops":["fetch"],"repos":["acme/demo"],"refs":["refs/heads/fix/*"],"secret":"git-secret-value"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("put git status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = post(admin, "/v1/keystore/resolve", `{"actor":"dash","name":"git/http","kind":"github-actions","repo":"acme/demo","ref":"refs/heads/fix/x"}`)
	if rec.Code == http.StatusOK || bytes.Contains(rec.Body.Bytes(), []byte("git-secret-value")) {
		t.Fatalf("git entry resolved status=%d body=%s", rec.Code, rec.Body.String())
	}
	// data plane: never mounted
	rec = post(srv.DataHandler(), "/v1/keystore/resolve", `{"actor":"dash","name":"github/cozzy1141","kind":"github-actions","repo":"cozzy1141/helloworld-1","ref":"refs/heads/feature-agent-test"}`)
	if rec.Code == http.StatusOK || bytes.Contains(rec.Body.Bytes(), []byte(secret)) {
		t.Fatalf("data plane resolve status=%d", rec.Code)
	}
}
