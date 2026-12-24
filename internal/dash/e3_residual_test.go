package dash

// E3 residual fixes (PLAN §2.1): policy null/corrupt must surface as
// status/error instead of silently presenting DefaultPolicy numbers, and
// the legacy direct creds path (no broker socket) must write through the
// unified DB so imports land in cred_secrets and deletes cannot resurrect
// on broker restart (DB wins).

import (
	"context"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/stickland1101/bridge/internal/credbroker"
	"github.com/stickland1101/bridge/internal/credevents"
)

func TestE3CollectSchedPolicyStatus(t *testing.T) {
	for _, tc := range []struct {
		name       string
		body       *string // nil = file missing
		wantStatus string
	}{
		{"null", strptr("null\n"), DataSourceStatusNoData},
		{"empty", strptr("  \n"), DataSourceStatusNoData},
		{"missing", nil, DataSourceStatusNoData},
		{"corrupt", strptr("{not json"), DataSourceStatusError},
		{"valid", strptr(`{"mode":"observe"}`), DataSourceStatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			policy, leases := writeSchedBase(t, dir)
			if tc.body == nil {
				policy = filepath.Join(dir, "absent-sched.json")
			} else {
				writeFile(t, policy, *tc.body)
			}
			cfg := Config{History: 5, SchedPolicyPath: policy, LeasesPath: leases}
			isolateColabStatePaths(t, &cfg)
			c := New(loadRouter(t, ""), cfg)
			st := c.collectSched()
			if st == nil {
				t.Fatal("collectSched nil")
			}
			if st.PolicyStatus != tc.wantStatus {
				t.Fatalf("policy_status = %q (err=%q), want %q", st.PolicyStatus, st.PolicyError, tc.wantStatus)
			}
			if tc.wantStatus == DataSourceStatusOK && st.PolicyError != "" {
				t.Fatalf("valid policy carries error %q", st.PolicyError)
			}
			if tc.wantStatus != DataSourceStatusOK && st.PolicyError == "" {
				t.Fatalf("status %q without policy_error detail", st.PolicyStatus)
			}
		})
	}
}

func strptr(s string) *string { return &s }

// TestE3DirectCredsDeleteDoesNotResurrect seeds the entry in BOTH
// cred_secrets (broker DB mode) and keys.json, deletes it through the dash
// legacy direct path (no broker socket), then reopens DB-mode like a broker
// restart: the entry must stay gone. It also proves a direct import lands
// in cred_secrets, not only keys.json.
func TestE3DirectCredsDeleteDoesNotResurrect(t *testing.T) {
	c, storeDir, keyFile := setupCredsDash(t, true)
	h := c.Handler("")
	master, err := credbroker.LoadKeyMaster(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	dbPath := c.cfg.CredsDBPath
	sink := credevents.OpenSink(credevents.Options{Path: dbPath})
	defer sink.Close()
	seed, err := credbroker.OpenKeyStoreWithOptions(
		filepath.Join(storeDir, credbroker.KeystoreFile), master, nil,
		credbroker.KeyStoreOptions{DB: credevents.NewBrokerSecretStore(sink), Source: "db"})
	if err != nil {
		t.Fatal(err)
	}
	in := credbroker.KeyInput{Name: "git/e3", Kind: "git", Username: "x-access-token",
		Upstream: "https://github.com", Secret: dashFakeSecret,
		Policy: credbroker.KeyPolicy{Ops: []string{"fetch"}, Repos: []string{"acme/demo"}}}
	if _, err := seed.Put("admin", in, false); err != nil {
		t.Fatal(err)
	}

	del := credsBody(t, map[string]any{"op": "delete", "name": "git/e3"})
	if w := doReq(h, "POST", "/api/creds", "admin", "apw", del); w.Code != http.StatusOK {
		t.Fatalf("direct delete status = %d body=%s", w.Code, w.Body.String())
	}

	// Broker-restart view: DB wins over keys.json.
	reopened, err := credbroker.OpenKeyStoreWithOptions(
		filepath.Join(storeDir, credbroker.KeystoreFile), master, nil,
		credbroker.KeyStoreOptions{DB: credevents.NewBrokerSecretStore(sink), Source: "db"})
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range reopened.List() {
		if e.Name == "git/e3" {
			t.Fatal("deleted entry resurrected after DB-mode reopen")
		}
	}
	rows, err := credevents.NewBrokerSecretStore(sink).LoadSecrets(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		if r.Name == "git/e3" {
			t.Fatal("cred_secrets row survived direct delete")
		}
	}

	// Direct import must land in cred_secrets too.
	imp := credsBody(t, map[string]any{"op": "import", "name": "git/e3b", "kind": "git",
		"username": "x-access-token", "upstream": "https://github.com",
		"ops": []string{"fetch"}, "repos": []string{"acme/demo"}, "secret": dashFakeSecret})
	if w := doReq(h, "POST", "/api/creds", "admin", "apw", imp); w.Code != http.StatusOK {
		t.Fatalf("direct import status = %d body=%s", w.Code, w.Body.String())
	}
	rows, err = credevents.NewBrokerSecretStore(sink).LoadSecrets(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, r := range rows {
		if r.Name == "git/e3b" {
			found = true
		}
	}
	if !found {
		t.Fatal("direct import did not land in cred_secrets")
	}
	// Escape read still works.
	if w := doReq(h, "GET", "/api/creds", "admin", "apw", ""); w.Code != http.StatusOK {
		t.Fatalf("escape list status = %d", w.Code)
	}
}
