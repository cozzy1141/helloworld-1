package dash

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/credbroker"
)

const dashFakeSecret = "ghs_dashfake_0123456789abcdefghij"

// setupCredsDash builds a collector whose keystore lives in a temp dir. When
// withKey is false the master key file is missing, which must surface as a
// hard error rather than a plaintext fallback.
func setupCredsDash(t *testing.T, withKey bool) (*Collector, string, string) {
	t.Helper()
	dir := t.TempDir()
	af := filepath.Join(dir, "admins.json")
	ap := filepath.Join(dir, "dash-audit.jsonl")
	st, err := NewAdminStore(af, ap, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertUser("admin", "apw", RoleAdmin); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertUser("view", "vpw", RoleViewer); err != nil {
		t.Fatal(err)
	}
	storeDir := filepath.Join(dir, "keystore")
	if err := os.MkdirAll(storeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	keyFile := filepath.Join(dir, "master.key")
	if withKey {
		if err := credbroker.GenerateKeyMaster(keyFile); err != nil {
			t.Fatal(err)
		}
	}
	rt := loadRouter(t, "")
	c := New(rt, Config{
		AdminStore:     st,
		CredsStorePath: storeDir,
		CredsKeyFile:   keyFile,
	})
	return c, storeDir, keyFile
}

func credsBody(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestCredsViewerForbidden(t *testing.T) {
	c, _, _ := setupCredsDash(t, true)
	h := c.Handler("")

	// viewer cannot even list: entry names are sensitive.
	if w := doReq(h, "GET", "/api/creds", "view", "vpw", ""); w.Code != http.StatusForbidden {
		t.Fatalf("viewer GET status = %d, want 403", w.Code)
	}
	body := credsBody(t, map[string]any{"op": "import", "name": "git/x", "kind": "git", "secret": dashFakeSecret})
	if w := doReq(h, "POST", "/api/creds", "view", "vpw", body); w.Code != http.StatusForbidden {
		t.Fatalf("viewer POST status = %d, want 403", w.Code)
	}
	// Nothing was written.
	if _, err := os.Stat(filepath.Join(c.cfg.CredsStorePath, credbroker.KeystoreFile)); !os.IsNotExist(err) {
		t.Fatalf("viewer import created the keystore: %v", err)
	}
}

func TestCredsMeExposesFlagNotStore(t *testing.T) {
	c, storeDir, _ := setupCredsDash(t, true)
	h := c.Handler("")
	w := doReq(h, "GET", "/api/state", "admin", "apw", "")
	if w.Code != http.StatusOK {
		t.Fatalf("state status = %d", w.Code)
	}
	var st struct {
		Viewer map[string]any `json:"me"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st.Viewer["creds_on"] != true {
		t.Fatalf("creds_on = %v", st.Viewer["creds_on"])
	}
	if bytes.Contains(w.Body.Bytes(), []byte(storeDir)) {
		t.Fatal("/api/me leaked the keystore path")
	}
}

func TestCredsAdminImportListRotateDelete(t *testing.T) {
	c, storeDir, _ := setupCredsDash(t, true)
	h := c.Handler("")

	body := credsBody(t, map[string]any{
		"op": "import", "name": "git/github", "kind": "git",
		"username": "x-access-token", "upstream": "https://github.com",
		"ops": []string{"fetch"}, "repos": []string{"acme/demo"}, "refs": []string{"refs/heads/fix/*"},
		"rotate_after_days": 90, "secret": dashFakeSecret,
	})
	w := doReq(h, "POST", "/api/creds", "admin", "apw", body)
	if w.Code != http.StatusOK {
		t.Fatalf("import status = %d body=%s", w.Code, w.Body.String())
	}
	if bytes.Contains(w.Body.Bytes(), []byte(dashFakeSecret)) {
		t.Fatal("import response echoed the value")
	}
	var resp struct {
		OK      bool             `json:"ok"`
		Entries []credsEntryView `json:"entries"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.OK || len(resp.Entries) != 1 || resp.Entries[0].Name != "git/github" {
		t.Fatalf("import response = %s", w.Body.String())
	}
	// On disk: encrypted, 0600, no value, no plaintext in the audit log.
	keyPath := filepath.Join(storeDir, credbroker.KeystoreFile)
	raw, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte(dashFakeSecret)) {
		t.Fatal("keys.json contains the plaintext value")
	}
	fi, err := os.Stat(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("keys.json mode = %04o", fi.Mode().Perm())
	}
	audit, _ := os.ReadFile(filepath.Join(storeDir, "audit.jsonl"))
	if bytes.Contains(audit, []byte(dashFakeSecret)) {
		t.Fatal("keystore audit contains the plaintext value")
	}

	// List returns metadata only.
	w = doReq(h, "GET", "/api/creds", "admin", "apw", "")
	if w.Code != http.StatusOK {
		t.Fatalf("list status = %d", w.Code)
	}
	if bytes.Contains(w.Body.Bytes(), []byte(dashFakeSecret)) {
		t.Fatal("list response contains the value")
	}
	if !bytes.Contains(w.Body.Bytes(), []byte("git/github")) {
		t.Fatalf("list response missing the entry: %s", w.Body.String())
	}

	// Duplicate import without op=update is refused.
	w = doReq(h, "POST", "/api/creds", "admin", "apw", body)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("duplicate import status = %d, want 400", w.Code)
	}

	// Update bumps the version.
	upd := credsBody(t, map[string]any{
		"op": "update", "name": "git/github", "kind": "git", "username": "x-access-token",
		"upstream": "https://github.com", "ops": []string{"fetch"}, "repos": []string{"acme/demo"},
		"refs": []string{"refs/heads/fix/*"}, "secret": dashFakeSecret + "v2",
	})
	if w := doReq(h, "POST", "/api/creds", "admin", "apw", upd); w.Code != http.StatusOK {
		t.Fatalf("update status = %d body=%s", w.Code, w.Body.String())
	}

	// Rotate accepts a new value; the old one is gone from disk.
	rot := credsBody(t, map[string]any{"op": "rotate", "name": "git/github", "secret": "ghs_rotated_0123456789abcdefgh"})
	if w := doReq(h, "POST", "/api/creds", "admin", "apw", rot); w.Code != http.StatusOK {
		t.Fatalf("rotate status = %d body=%s", w.Code, w.Body.String())
	}
	raw, _ = os.ReadFile(keyPath)
	if bytes.Contains(raw, []byte(dashFakeSecret)) {
		t.Fatal("keys.json still contains the pre-rotation value")
	}

	// Delete removes the entry.
	del := credsBody(t, map[string]any{"op": "delete", "name": "git/github"})
	if w := doReq(h, "POST", "/api/creds", "admin", "apw", del); w.Code != http.StatusOK {
		t.Fatalf("delete status = %d body=%s", w.Code, w.Body.String())
	}
	w = doReq(h, "GET", "/api/creds", "admin", "apw", "")
	var after struct {
		Entries []credsEntryView `json:"entries"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &after)
	if len(after.Entries) != 0 {
		t.Fatalf("entry survived delete: %s", w.Body.String())
	}
	// The admin audit trail records every action, without a value.
	dashAudit, _ := os.ReadFile(filepath.Join(filepath.Dir(storeDir), "dash-audit.jsonl"))
	for _, want := range []string{"creds.import", "creds.rotate", "creds.delete"} {
		if !bytes.Contains(dashAudit, []byte(want)) {
			t.Fatalf("dash audit missing %s: %s", want, dashAudit)
		}
	}
	if bytes.Contains(dashAudit, []byte(dashFakeSecret)) {
		t.Fatal("dash audit contains the value")
	}
}

func TestCredsMissingMasterKeyFailsClosed(t *testing.T) {
	c, storeDir, _ := setupCredsDash(t, false)
	h := c.Handler("")

	// The view reports the failure instead of pretending to be empty.
	w := doReq(h, "GET", "/api/creds", "admin", "apw", "")
	if w.Code != http.StatusOK {
		t.Fatalf("list status = %d", w.Code)
	}
	var v credsView
	if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
		t.Fatal(err)
	}
	if v.OK || v.Error == "" {
		t.Fatalf("view with a missing master key = %s", w.Body.String())
	}
	// Import is refused and writes nothing.
	body := credsBody(t, map[string]any{"op": "import", "name": "git/x", "kind": "git", "secret": dashFakeSecret})
	if w := doReq(h, "POST", "/api/creds", "admin", "apw", body); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("import without master key status = %d, want 503", w.Code)
	}
	if _, err := os.Stat(filepath.Join(storeDir, credbroker.KeystoreFile)); !os.IsNotExist(err) {
		t.Fatalf("failed import created keys.json: %v", err)
	}
}

func TestCredsDisabledServiceUnavailable(t *testing.T) {
	rt := loadRouter(t, "")
	st, _ := NewAdminStore("", "", "admin", "pw")
	c := New(rt, Config{AdminStore: st})
	h := c.Handler("")
	if w := doReq(h, "GET", "/api/creds", "admin", "pw", ""); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled GET status = %d, want 503", w.Code)
	}
	body := credsBody(t, map[string]any{"op": "import", "name": "git/x", "kind": "git", "secret": "x"})
	if w := doReq(h, "POST", "/api/creds", "admin", "pw", body); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled POST status = %d, want 503", w.Code)
	}
}

// TestCredsRequiresCSRFHeader proves the write route keeps the dash CSRF guard
// even for an admin.
func TestCredsRequiresCSRFHeader(t *testing.T) {
	c, storeDir, _ := setupCredsDash(t, true)
	h := c.Handler("")
	body := credsBody(t, map[string]any{"op": "import", "name": "git/x", "kind": "git", "secret": dashFakeSecret})
	req := httptest.NewRequest(http.MethodPost, "/api/creds", strings.NewReader(body))
	req.SetBasicAuth("admin", "apw")
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code == http.StatusOK {
		t.Fatal("POST without X-Bridge-Dash succeeded")
	}
	if _, err := os.Stat(filepath.Join(storeDir, credbroker.KeystoreFile)); !os.IsNotExist(err) {
		t.Fatal("CSRF-less POST wrote the keystore")
	}
}
