package credbroker

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// S4/S5: login-session kind, policy-bound resolve only for account-node-daemon.
func TestLoginSessionKindAndResolvePolicy(t *testing.T) {
	f := newKeyFixture(t)
	st, err := OpenStore("")
	if err != nil { t.Fatal(err) }
	srv := NewServer(st, f.ks.audit, nil)
	srv.SetKeyStore(f.ks)
	admin := srv.AdminHandler()
	post := func(body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/v1/keystore/resolve", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		admin.ServeHTTP(rec, req)
		return rec
	}
	_, err = f.ks.Put("dash-loginflow", KeyInput{
		Name: "login/muse/abc123", Kind: KeyKindLoginSession, Username: "a@example.com",
		Upstream: "https://muse.ai", Secret: "sess=SECRET1; m=SECRET2",
		Policy: KeyPolicy{Ops: []string{OpInject}, Hosts: []string{".muse.ai", ".meta.com"}, Consumers: []string{"account-node-daemon"}},
	}, false)
	if err != nil { t.Fatal(err) }
	ok := post(`{"actor":"account-node-daemon","name":"login/muse/abc123","kind":"login-session","consumer":"account-node-daemon","host":".muse.ai"}`)
	if ok.Code != http.StatusOK || !strings.Contains(ok.Body.String(), "SECRET1") {
		t.Fatalf("daemon resolve=%d %s", ok.Code, ok.Body.String())
	}
	for name, body := range map[string]string{
		"wrong actor":    `{"actor":"dash","name":"login/muse/abc123","kind":"login-session","consumer":"account-node-daemon","host":".muse.ai"}`,
		"wrong consumer": `{"actor":"account-node-daemon","name":"login/muse/abc123","kind":"login-session","consumer":"other","host":".muse.ai"}`,
		"wrong host":     `{"actor":"account-node-daemon","name":"login/muse/abc123","kind":"login-session","consumer":"account-node-daemon","host":".example.com"}`,
	} {
		if rec := post(body); rec.Code == http.StatusOK || strings.Contains(rec.Body.String(), "SECRET") {
			t.Fatalf("%s resolve=%d %s", name, rec.Code, rec.Body.String())
		}
	}
	if _, err := f.ks.Put("x", KeyInput{Name: "login/muse/bad", Kind: KeyKindLoginSession, Secret: "s=1",
		Policy: KeyPolicy{Ops: []string{OpInject}}}, false); err == nil {
		t.Fatal("login-session without hosts/consumers must be rejected")
	}
}
