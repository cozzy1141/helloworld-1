package credbroker

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// TestDataPlaneIngressPrefix proves the public /v1/cred route is a pure alias:
// health and git routes work with the prefix, the bare routes are unchanged,
// and no admin route becomes reachable. A request without a token keeps the
// 401 shape so an ingress can be probed safely.
func TestDataPlaneIngressPrefix(t *testing.T) {
	e := newE2E(t, defaultE2EGrants())
	data := httptest.NewServer(e.server.DataHandler())
	defer data.Close()

	get := func(path, auth string) (int, string) {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, data.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if auth != "" {
			req.Header.Set("Authorization", "Bearer "+auth)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return resp.StatusCode, string(body)
	}

	for _, path := range []string{"/healthz", DataPathPrefix + "/healthz"} {
		if code, body := get(path, ""); code != http.StatusOK || !strings.Contains(body, `"ok":true`) {
			t.Fatalf("%s health = %d %q", path, code, body)
		}
	}

	gitPath := "/v1/git/git%2Ftest/owner/demo.git/info/refs?service=git-upload-pack"
	for _, path := range []string{gitPath, DataPathPrefix + gitPath} {
		if code, body := get(path, ""); code != http.StatusUnauthorized {
			t.Fatalf("%s without token = %d %q, want 401", path, code, body)
		}
	}

	for _, path := range []string{
		DataPathPrefix + "/v1/capability",
		DataPathPrefix + "/v1/capability/list",
		DataPathPrefix + "/v1/lease/bootstrap",
		DataPathPrefix + "/admin/entries",
	} {
		if code, _ := get(path, e.token); code != http.StatusNotFound {
			t.Fatalf("%s = %d, admin/unknown route must be 404", path, code)
		}
	}

	raw, err := os.ReadFile(e.auditFn)
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	if !strings.Contains(text, `"code":"token-missing"`) {
		t.Fatalf("missing-token request was not audited: %s", text)
	}
	if !strings.Contains(text, `"code":"route-not-found"`) {
		t.Fatalf("unknown prefixed route was not audited: %s", text)
	}
	if strings.Contains(text, e.token) || strings.Contains(text, bundleTestSecret) {
		t.Fatal("audit log contains a token or upstream secret")
	}
}
