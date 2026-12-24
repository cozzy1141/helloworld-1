package credbroker

// E3 residual fix (PLAN §2.1): a keys.json mirror failure in DB mode must be
// visible — logged at failure/recovery and surfaced on /healthz — instead of
// only sitting in lastMirrorErr where nothing reads it. Otherwise flipping
// the keys_json escape switch silently loses every update made while the
// mirror was broken.

import (
	"bytes"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestE3MirrorFailureVisible(t *testing.T) {
	_, raw := testMasterRaw(t)
	dir := t.TempDir()
	roDir := filepath.Join(dir, "ro")
	if err := os.MkdirAll(roDir, 0o700); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(roDir, KeystoreFile)
	db := newFakeSecretStore()
	ks, err := OpenKeyStoreWithOptions(keyPath, raw, nil, KeyStoreOptions{DB: db, Source: "db"})
	if err != nil {
		t.Fatal(err)
	}
	// Break the mirror target after open: keys.json as a directory makes
	// saveLocked's rename fail (root-proof, unlike chmod) while the DB
	// write still succeeds.
	if err := os.Mkdir(keyPath, 0o700); err != nil {
		t.Fatal(err)
	}

	var logBuf bytes.Buffer
	old := log.Writer()
	log.SetOutput(&logBuf)
	defer log.SetOutput(old)

	if _, err := ks.Put("admin", gitKeyInput("git/mirror", "fake-mirror-secret"), false); err != nil {
		t.Fatalf("DB put must succeed despite mirror failure: %v", err)
	}
	if ks.LastMirrorError() == "" {
		t.Fatal("LastMirrorError empty after mirror failure")
	}
	if !strings.Contains(logBuf.String(), "mirror") {
		t.Fatalf("mirror failure not logged: %q", logBuf.String())
	}

	srv := &Server{}
	srv.SetKeyStore(ks)
	rec := httptest.NewRecorder()
	srv.AdminHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("healthz = %d %q", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"keys_json_mirror":"error"`) {
		t.Fatalf("healthz does not surface mirror failure: %q", rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), roDir) {
		t.Fatalf("healthz leaks mirror path/detail: %q", rec.Body.String())
	}

	// Recovery is logged and clears the healthz flag.
	if err := os.Remove(keyPath); err != nil {
		t.Fatal(err)
	}
	logBuf.Reset()
	if _, err := ks.Put("admin", gitKeyInput("git/mirror", "fake-mirror-secret-v2"), true); err != nil {
		t.Fatal(err)
	}
	if ks.LastMirrorError() != "" {
		t.Fatalf("LastMirrorError not cleared: %q", ks.LastMirrorError())
	}
	if !strings.Contains(logBuf.String(), "mirror") {
		t.Fatalf("mirror recovery not logged: %q", logBuf.String())
	}
	rec = httptest.NewRecorder()
	srv.AdminHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if strings.Contains(rec.Body.String(), `"keys_json_mirror":"error"`) {
		t.Fatalf("healthz still flags mirror after recovery: %q", rec.Body.String())
	}
}
