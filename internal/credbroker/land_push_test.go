package credbroker

import (
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Admin land real-push wiring (PLAN §1.4): with both switches on, the broker
// itself must verify live main (CAS), the candidate tree against the tested
// tree, and FF ancestry from upstream objects — never trusting caller-asserted
// heads — then push refs/heads/main and read it back. Fixtures use a local
// bare upstream; no network, no real credential.

func landGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t",
		"GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t",
		"GIT_CONFIG_NOSYSTEM=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v: %s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

// landFixture builds upstream <tmp>/stickland1101/bridge.git with main at
// base and a candidate commit (child of base) reachable only from
// refs/heads/candidate/train-1, mirroring a gate-published candidate.
func landFixture(t *testing.T) (srv *Server, upstream, base, cand, candTree string) {
	t.Helper()
	root := t.TempDir()
	upstream = filepath.Join(root, "stickland1101", "bridge.git")
	if err := os.MkdirAll(filepath.Dir(upstream), 0o755); err != nil {
		t.Fatal(err)
	}
	landGit(t, root, "init", "--bare", "-q", "-b", "main", upstream)
	// GitHub serves reachable-SHA wants; mirror that for fetch-by-OID.
	landGit(t, upstream, "config", "uploadpack.allowAnySHA1InWant", "true")
	work := filepath.Join(root, "work")
	landGit(t, root, "clone", "-q", upstream, work)
	if err := os.WriteFile(filepath.Join(work, "a.txt"), []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	landGit(t, work, "add", ".")
	landGit(t, work, "commit", "-qm", "base")
	landGit(t, work, "push", "-q", "origin", "HEAD:refs/heads/main")
	base = landGit(t, work, "rev-parse", "HEAD")
	if err := os.WriteFile(filepath.Join(work, "b.txt"), []byte("cand\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	landGit(t, work, "add", ".")
	landGit(t, work, "commit", "-qm", "candidate")
	landGit(t, work, "push", "-q", "origin", "HEAD:refs/heads/candidate/train-1")
	cand = landGit(t, work, "rev-parse", "HEAD")
	candTree = landGit(t, work, "rev-parse", "HEAD^{tree}")

	t.Setenv("LAND_TEST_TOKEN", "dummy")
	audit, err := OpenAuditLog(filepath.Join(t.TempDir(), "audit.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	srv = NewServer(nil, audit, map[string]Entry{
		"git/github": {Name: "git/github", Kind: KindGit, Upstream: root, TokenEnv: "LAND_TEST_TOKEN"},
	})
	return srv, upstream, base, cand, candTree
}

func landRealBody(base, cand, tree string) string {
	raw, _ := json.Marshal(map[string]any{
		"repo":     "stickland1101/bridge",
		"train_id": "train-1",
		"candidate": map[string]any{
			"parent_sha": base, "head_sha": cand, "tree_hash": tree,
		},
		"tested_tree_hash":   tree,
		"verdict":            "GREEN",
		"live_main_head":     base,
		"expected_main_head": base,
	})
	return string(raw)
}

func TestAdminLandRealPushFastForwardsMainAndReadsBack(t *testing.T) {
	t.Setenv("TRUNK_LAND_ENABLED", "1")
	t.Setenv("TRUNK_LAND_REAL", "1")
	srv, upstream, base, cand, tree := landFixture(t)
	code, out := postLand(t, srv.AdminHandler(), landRealBody(base, cand, tree))
	if code != http.StatusOK || out["ok"] != true || out["action"] != "pushed" ||
		out["mode"] != "real" || out["pushed"] != true {
		t.Fatalf("real land HTTP %d = %v, want pushed/real/pushed=true", code, out)
	}
	if got := landGit(t, upstream, "rev-parse", "refs/heads/main"); got != cand {
		t.Fatalf("upstream main=%s want candidate %s", got, cand)
	}
}

func TestAdminLandRealPushRefusesTreeMismatchAndAdvancedMain(t *testing.T) {
	t.Setenv("TRUNK_LAND_ENABLED", "1")
	t.Setenv("TRUNK_LAND_REAL", "1")
	srv, upstream, base, cand, tree := landFixture(t)

	// Tested tree lies about the candidate's real tree: broker re-reads the
	// fetched commit tree and must refuse, main untouched.
	bogus := strings.Repeat("d", 40)
	_, out := postLand(t, srv.AdminHandler(), landRealBody(base, cand, bogus))
	_ = tree
	if out["ok"] != false || out["pushed"] != false {
		t.Fatalf("tree-mismatch land = %v, want denied pushed=false", out)
	}
	if got := landGit(t, upstream, "rev-parse", "refs/heads/main"); got != base {
		t.Fatalf("main moved on tree mismatch: %s != %s", got, base)
	}

	// Main advanced past the caller's asserted head (CAS): caller still
	// claims live=base, broker ls-remote sees candidate already on main.
	landGit(t, upstream, "update-ref", "refs/heads/main", cand)
	_, out = postLand(t, srv.AdminHandler(), landRealBody(base, cand, tree))
	if out["ok"] != false || out["pushed"] != false {
		t.Fatalf("advanced-main land = %v, want denied pushed=false", out)
	}
}
