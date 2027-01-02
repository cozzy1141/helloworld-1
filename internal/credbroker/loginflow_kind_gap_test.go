package credbroker

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// S7 then_hash=cb084ab7: deleting a login-session account removes the vault
// entry so a later resolve by the policy-allowed daemon finds nothing and
// never returns the deleted cookie plaintext.
func TestGapLoginSessionDeleteLeavesNoVaultResidue(t *testing.T) {
	f := newKeyFixture(t)
	st, err := OpenStore("")
	if err != nil {
		t.Fatal(err)
	}
	srv := NewServer(st, f.ks.audit, nil)
	srv.SetKeyStore(f.ks)
	admin := srv.AdminHandler()
	post := func(path, body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		admin.ServeHTTP(rec, req)
		return rec
	}
	const name = "login/muse/delete-me"
	const fakeCookie = "FAKE_COOKIE_S7_VAULT_DELETE"
	if _, err := f.ks.Put("dash-loginflow", KeyInput{
		Name: name, Kind: KeyKindLoginSession, Username: "del@example.com",
		Upstream: "https://muse.ai", Secret: "sess=" + fakeCookie,
		Policy: KeyPolicy{Ops: []string{OpInject}, Hosts: []string{".muse.ai", ".meta.com"}, Consumers: []string{"account-node-daemon"}},
	}, false); err != nil {
		t.Fatal(err)
	}
	resolveBody := `{"actor":"account-node-daemon","name":"` + name + `","kind":"login-session","consumer":"account-node-daemon","host":".muse.ai"}`
	ok := post("/v1/keystore/resolve", resolveBody)
	if ok.Code != http.StatusOK || !strings.Contains(ok.Body.String(), fakeCookie) {
		t.Fatalf("resolve before delete=%d %s", ok.Code, ok.Body.String())
	}
	del := post("/v1/keystore/delete", `{"actor":"dash-loginflow","name":"`+name+`"}`)
	if del.Code != http.StatusOK || !strings.Contains(del.Body.String(), `"ok":true`) {
		t.Fatalf("delete=%d %s", del.Code, del.Body.String())
	}
	after := post("/v1/keystore/resolve", resolveBody)
	if after.Code == http.StatusOK || strings.Contains(after.Body.String(), fakeCookie) {
		t.Fatalf("resolve after delete must fail without secret: %d %s", after.Code, after.Body.String())
	}
	list := post("/v1/keystore/list", `{}`)
	if strings.Contains(list.Body.String(), name) || strings.Contains(list.Body.String(), fakeCookie) {
		t.Fatalf("list after delete still has entry/secret: %d %s", list.Code, list.Body.String())
	}
}
