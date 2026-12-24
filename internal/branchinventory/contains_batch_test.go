package branchinventory

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/branchcleanup"
)

// Contains batch: ancestry for every head must come from one rev-list per
// base, never one merge-base --is-ancestor per head per base.
func TestInventoryContainsBatchOneRevListPerBase(t *testing.T) {
	r := &fakeRunner{
		t:     t,
		heads: fixtureHeads(),
		present: map[string]bool{
			tipMain: true, tipBeta: true, tipMergedM: true, tipMergedB: true,
			tipUnmerged: true, tipOrphan: true, tipBackup: true, tipLive: true,
		},
		ancestor: map[string]bool{
			tipMain + " " + tipMain:    true,
			tipBeta + " " + tipBeta:    true,
			tipMergedM + " " + tipMain: true,
			tipMergedB + " " + tipBeta: true,
		},
		common: map[string]bool{tipUnmerged + " " + tipMain: true},
	}
	res, err := Inventory(context.Background(), Options{
		Dir: "/work/repo", Remote: "origin", Repo: "bridge",
		Bases: []string{"main", "beta"}, Runner: r,
	})
	if err != nil {
		t.Fatalf("Inventory: %v", err)
	}
	revList, isAncestor := 0, 0
	for _, call := range r.calls {
		if call[0] == "rev-list" {
			revList++
		}
		if len(call) > 1 && call[1] == "--is-ancestor" {
			isAncestor++
		}
	}
	if revList != 2 || isAncestor != 0 {
		t.Fatalf("contains batch: rev-list=%d is-ancestor=%d, want 2/0 (calls=%v)", revList, isAncestor, r.calls)
	}
	got := map[string]string{}
	for _, e := range res.Entries {
		got[e.Branch] = e.Class
		if e.Branch == "fix/merged-main" && strings.Join(e.MergedInto, ",") != "main" {
			t.Fatalf("merged-main MergedInto=%v", e.MergedInto)
		}
		if e.Branch == "fix/merged-beta" && strings.Join(e.MergedInto, ",") != "beta" {
			t.Fatalf("merged-beta MergedInto=%v", e.MergedInto)
		}
	}
	if got["fix/unmerged"] != ClassUnmerged || got["fix/orphan"] != ClassOrphan {
		t.Fatalf("classes changed: %v", got)
	}
}

// A base whose rev-list fails (shallow/missing objects) is UNKNOWN evidence,
// never a negative: unmerged-looking heads stay unknown, heads merged into
// the other base still classify merged.
func TestInventoryContainsBatchRevListErrorIsUnknown(t *testing.T) {
	r := &fakeRunner{
		t:     t,
		heads: fixtureHeads(),
		present: map[string]bool{
			tipMain: true, tipBeta: true, tipMergedM: true, tipMergedB: true,
			tipUnmerged: true, tipOrphan: true, tipBackup: true, tipLive: true,
		},
		ancestor: map[string]bool{
			tipMain + " " + tipMain:    true,
			tipMergedM + " " + tipMain: true,
		},
		common:     map[string]bool{tipUnmerged + " " + tipMain: true},
		revListErr: map[string]bool{tipBeta: true},
	}
	res, err := Inventory(context.Background(), Options{
		Dir: "/work/repo", Remote: "origin", Repo: "bridge",
		Bases: []string{"main", "beta"}, Runner: r,
	})
	if err != nil {
		t.Fatalf("Inventory: %v", err)
	}
	got := map[string]Entry{}
	for _, e := range res.Entries {
		got[e.Branch] = e
	}
	if got["fix/merged-main"].Class != ClassMergedNotDeleted {
		t.Fatalf("merged-main = %+v", got["fix/merged-main"])
	}
	for _, b := range []string{"fix/unmerged", "fix/orphan", "fix/merged-beta"} {
		if got[b].Class != ClassUnknown || got[b].Reason != ReasonAncestryError {
			t.Fatalf("%s = %+v, want unknown/%s", b, got[b], ReasonAncestryError)
		}
	}
}

// Real git smoke: rev-list reachable set classifies merged/unmerged/orphan
// exactly like per-pair is-ancestor did.
func TestInventoryContainsBatchRealGit(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available")
	}
	dir := t.TempDir()
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	commit := func(name string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0o644); err != nil {
			t.Fatal(err)
		}
		git("add", name)
		git("commit", "-q", "-m", name)
	}
	git("init", "-q", "-b", "main")
	commit("a.txt")
	git("branch", "fix/merged")
	commit("b.txt")
	git("branch", "beta")
	git("checkout", "-q", "-b", "fix/unmerged", "HEAD~1")
	commit("c.txt")
	git("checkout", "-q", "--orphan", "fix/orphan")
	git("rm", "-q", "-rf", ".")
	commit("d.txt")
	git("checkout", "-q", "main")

	res, err := Inventory(context.Background(), Options{
		Dir: dir, Remote: dir, Bases: []string{"main", "beta"},
		Runner: branchcleanup.GitRunner{},
	})
	if err != nil {
		t.Fatalf("Inventory: %v", err)
	}
	got := map[string]string{}
	for _, e := range res.Entries {
		got[e.Branch] = e.Class
	}
	want := map[string]string{
		"main": ClassProtected, "beta": ClassProtected,
		"fix/merged": ClassMergedNotDeleted, "fix/unmerged": ClassUnmerged,
		"fix/orphan": ClassOrphan,
	}
	for b, class := range want {
		if got[b] != class {
			t.Fatalf("%s = %q want %q (all=%v)", b, got[b], class, got)
		}
	}
}
