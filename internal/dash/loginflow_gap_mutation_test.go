package dash

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Mutation补测 (slow lane 53279986038 score=75): daemon delete HTTP>=300 and
// vault-delete failure branches had no covering assertion.
func gapSeededDeleteHandler(t *testing.T, daemonStatus int, vaultErr error, vaultDeleted *bool) http.Handler {
	t.Helper()
	dir := t.TempDir()
	st, _ := gapAdminStore(t, dir)
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(daemonStatus)
		_, _ = w.Write([]byte(`{"ok":false,"error":"daemon boom"}`))
	}))
	t.Cleanup(daemon.Close)
	regPath := filepath.Join(dir, "loginflow-accounts.json")
	seed := `[{"id":"muse-x","provider":"muse","email":"a@example.com","auth_state":"online","cred_ref":"cred://login/muse/x","canary":"pass","updated_at":"2027-01-02T00:00:00Z"}]`
	if err := os.WriteFile(regPath, []byte(seed), 0o600); err != nil {
		t.Fatal(err)
	}
	c := New(loadRouter(t, ""), Config{AdminStore: st,
		LoginFlowAccountsPath: regPath, LoginFlowDaemonURL: daemon.URL,
		LoginFlowVaultDelete: func(ctx context.Context, name string) error {
			*vaultDeleted = true
			return vaultErr
		},
	})
	return c.Handler("")
}

func TestGapDeleteDaemonHTTPErrorRetainsRow(t *testing.T) {
	vaultDeleted := false
	h := gapSeededDeleteHandler(t, http.StatusInternalServerError, nil, &vaultDeleted)
	w := doReq(h, "DELETE", "/api/loginflow/accounts/muse-x", "admin", "apw", "")
	if w.Code != http.StatusBadGateway || !strings.Contains(w.Body.String(), `"step":"inject"`) {
		t.Fatalf("daemon 500 delete=%d %s want 502 step=inject", w.Code, w.Body.String())
	}
	if vaultDeleted {
		t.Fatalf("vault must not be deleted when daemon delete unconfirmed")
	}
	if accts := gapRegistryAccounts(t, h); len(accts) != 1 {
		t.Fatalf("registry row must be retained, got %v", accts)
	}
}

func TestGapDeleteDaemonNotFoundProceeds(t *testing.T) {
	vaultDeleted := false
	h := gapSeededDeleteHandler(t, http.StatusNotFound, nil, &vaultDeleted)
	w := doReq(h, "DELETE", "/api/loginflow/accounts/muse-x", "admin", "apw", "")
	if w.Code != http.StatusOK {
		t.Fatalf("daemon 404 delete=%d %s want 200 (already gone)", w.Code, w.Body.String())
	}
	if !vaultDeleted {
		t.Fatalf("vault delete must run after daemon 404")
	}
	if accts := gapRegistryAccounts(t, h); len(accts) != 0 {
		t.Fatalf("registry must be empty, got %v", accts)
	}
}

func TestGapDeleteVaultFailureRetainsRow(t *testing.T) {
	vaultDeleted := false
	h := gapSeededDeleteHandler(t, http.StatusOK, errors.New("vault boom"), &vaultDeleted)
	w := doReq(h, "DELETE", "/api/loginflow/accounts/muse-x", "admin", "apw", "")
	if w.Code != http.StatusBadGateway || !strings.Contains(w.Body.String(), `"step":"store"`) {
		t.Fatalf("vault failure delete=%d %s want 502 step=store", w.Code, w.Body.String())
	}
	if accts := gapRegistryAccounts(t, h); len(accts) != 1 {
		t.Fatalf("registry row must be retained on vault failure, got %v", accts)
	}
}
