package prodshadow

// Scenario table (frozen 2026-12-29, row prod-local-shadow, change_kind=infra;
// required test types: integration, acceptance, regression):
// Given prod and shadow run the same image digest, a read-only DB snapshot
// with recorded source/time/sha256, healthz answering JSON {"ok":true}, and
// the shadow on the single-writer host with ReadOnly=true
// When Check runs Then OK=true and the snapshot sha is reported.
// Counterexamples (each must fail closed, OK=false):
// digest mismatch/malformed; snapshot == prod DB path; snapshot writable;
// snapshot sha mismatch/missing; source empty; taken-at zero/future;
// healthz non-200/HTML/ok=false; shadow host != writer host; ReadOnly=false;
// healthz URL malformed or not a /healthz path.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var testNow = time.Date(2026, 12, 29, 17, 30, 0, 0, time.UTC)

func writeSnapshot(t *testing.T, content string, perm os.FileMode) (string, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "bridge-snapshot.db")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, perm); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(content))
	return path, hex.EncodeToString(sum[:])
}

func healthzServer(t *testing.T, code int, ctype, body string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			t.Errorf("probe path = %q, want /healthz", r.URL.Path)
		}
		w.Header().Set("Content-Type", ctype)
		w.WriteHeader(code)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func goodPlan(t *testing.T) Plan {
	t.Helper()
	snap, sum := writeSnapshot(t, "sqlite-snapshot-bytes", 0o400)
	srv := healthzServer(t, http.StatusOK, "application/json", `{"ok":true}`)
	digest := "sha256:" + strings.Repeat("a", 64)
	return Plan{
		ProdDigest: digest, ShadowDigest: digest,
		ProdDBPath: "/srv/bridge/bridge.db", SnapshotPath: snap,
		ExpectedSnapshotSHA256: sum, SnapshotSource: "8.221.108.244:bridge.db sqlite backup",
		SnapshotTakenAt: testNow.Add(-time.Hour),
		HealthzURL:      srv.URL + "/healthz",
		WriterHost:      "8.221.108.244", ShadowHost: "8.221.108.244",
		ReadOnly: true,
	}
}

func TestCheckAcceptanceSameDigestReadOnlySnapshotHealthz(t *testing.T) {
	p := goodPlan(t)
	rep := Check(context.Background(), p, nil, testNow)
	if !rep.OK {
		t.Fatalf("Check = %+v, want OK", rep)
	}
	if rep.SnapshotSHA256 != p.ExpectedSnapshotSHA256 {
		t.Fatalf("SnapshotSHA256 = %q, want %q", rep.SnapshotSHA256, p.ExpectedSnapshotSHA256)
	}
	if len(rep.Problems) != 0 {
		t.Fatalf("Problems = %v, want none", rep.Problems)
	}
}

func TestCheckCounterexamplesFailClosed(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(t *testing.T, p *Plan)
		want   string
	}{
		{"digest mismatch", func(t *testing.T, p *Plan) { p.ShadowDigest = "sha256:" + strings.Repeat("b", 64) }, "digest mismatch"},
		{"digest malformed", func(t *testing.T, p *Plan) { p.ProdDigest, p.ShadowDigest = "latest", "latest" }, "digest"},
		{"digest uppercase", func(t *testing.T, p *Plan) {
			p.ProdDigest = "sha256:" + strings.Repeat("A", 64)
			p.ShadowDigest = p.ProdDigest
		}, "digest"},
		{"snapshot is prod db", func(t *testing.T, p *Plan) { p.SnapshotPath = p.ProdDBPath }, "snapshot path equals prod DB path"},
		{"snapshot writable", func(t *testing.T, p *Plan) {
			path, sum := writeSnapshot(t, "sqlite-snapshot-bytes", 0o600)
			p.SnapshotPath, p.ExpectedSnapshotSHA256 = path, sum
		}, "writable"},
		{"snapshot sha mismatch", func(t *testing.T, p *Plan) { p.ExpectedSnapshotSHA256 = strings.Repeat("0", 64) }, "sha256 mismatch"},
		{"snapshot missing", func(t *testing.T, p *Plan) { p.SnapshotPath = filepath.Join(t.TempDir(), "nope.db") }, "snapshot"},
		{"expected sha malformed", func(t *testing.T, p *Plan) { p.ExpectedSnapshotSHA256 = "xyz" }, "expected snapshot sha256"},
		{"source empty", func(t *testing.T, p *Plan) { p.SnapshotSource = " " }, "snapshot source"},
		{"taken at zero", func(t *testing.T, p *Plan) { p.SnapshotTakenAt = time.Time{} }, "snapshot taken-at"},
		{"taken at future", func(t *testing.T, p *Plan) { p.SnapshotTakenAt = testNow.Add(time.Hour) }, "future"},
		{"shadow host differs", func(t *testing.T, p *Plan) { p.ShadowHost = "10.0.0.9" }, "single-writer host"},
		{"writer host empty", func(t *testing.T, p *Plan) { p.WriterHost, p.ShadowHost = "", "" }, "writer host"},
		{"not read only", func(t *testing.T, p *Plan) { p.ReadOnly = false }, "read-only"},
		{"healthz url malformed", func(t *testing.T, p *Plan) { p.HealthzURL = "://bad" }, "healthz url"},
		{"healthz url wrong path", func(t *testing.T, p *Plan) { p.HealthzURL = "http://127.0.0.1:9/status" }, "/healthz"},
		{"healthz url wrong scheme", func(t *testing.T, p *Plan) { p.HealthzURL = "ftp://127.0.0.1/healthz" }, "healthz url"},
		{"healthz 500", func(t *testing.T, p *Plan) {
			p.HealthzURL = healthzServer(t, 500, "application/json", `{"ok":true}`).URL + "/healthz"
		}, "healthz status 500"},
		{"healthz html", func(t *testing.T, p *Plan) {
			p.HealthzURL = healthzServer(t, 200, "text/html", "<!doctype html>").URL + "/healthz"
		}, "healthz"},
		{"healthz ok false", func(t *testing.T, p *Plan) {
			p.HealthzURL = healthzServer(t, 200, "application/json", `{"ok":false}`).URL + "/healthz"
		}, "ok != true"},
		{"healthz ok missing", func(t *testing.T, p *Plan) {
			p.HealthzURL = healthzServer(t, 200, "application/json", `{}`).URL + "/healthz"
		}, "ok != true"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := goodPlan(t)
			tc.mutate(t, &p)
			rep := Check(context.Background(), p, nil, testNow)
			if rep.OK {
				t.Fatalf("Check OK=true, want fail-closed (%s)", tc.name)
			}
			if !strings.Contains(strings.Join(rep.Problems, "; "), tc.want) {
				t.Fatalf("Problems = %v, want substring %q", rep.Problems, tc.want)
			}
		})
	}
}

func TestValidateAtAcceptsTrailingSlashHealthz(t *testing.T) {
	p := goodPlan(t)
	p.HealthzURL += "/"
	if err := p.ValidateAt(testNow); err != nil {
		t.Fatalf("ValidateAt = %v, want nil", err)
	}
}
