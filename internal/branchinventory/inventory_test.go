package branchinventory

import (
	"context"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/branchcleanup"
)

type fakeRunner struct {
	t          *testing.T
	heads      string
	present    map[string]bool
	ancestor   map[string]bool
	common     map[string]bool
	revListErr map[string]bool
	calls      [][]string
}

func (f *fakeRunner) Run(_ context.Context, _ string, args ...string) branchcleanup.CmdResult {
	f.calls = append(f.calls, append([]string(nil), args...))
	switch args[0] {
	case "ls-remote":
		return branchcleanup.CmdResult{Stdout: f.heads}
	case "cat-file":
		oid := strings.TrimSuffix(args[2], "^{commit}")
		if f.present[oid] {
			return branchcleanup.CmdResult{}
		}
		return branchcleanup.CmdResult{ExitCode: 128}
	case "rev-list":
		if f.revListErr[args[1]] {
			return branchcleanup.CmdResult{ExitCode: 128, Stderr: "fatal: bad object"}
		}
		var out strings.Builder
		for pair := range f.ancestor {
			parts := strings.Split(pair, " ")
			if len(parts) == 2 && parts[1] == args[1] {
				out.WriteString(parts[0] + "\n")
			}
		}
		return branchcleanup.CmdResult{Stdout: out.String()}
	case "merge-base":
		if len(args) > 1 && args[1] == "--is-ancestor" {
			if f.ancestor[args[2]+" "+args[3]] {
				return branchcleanup.CmdResult{}
			}
			return branchcleanup.CmdResult{ExitCode: 1}
		}
		if f.common[args[1]+" "+args[2]] {
			return branchcleanup.CmdResult{Stdout: "0123456789012345678901234567890123456789\n"}
		}
		return branchcleanup.CmdResult{ExitCode: 1}
	default:
		f.t.Fatalf("unexpected git command: %v", args)
		return branchcleanup.CmdResult{ExitCode: -1}
	}
}

const (
	tipMain     = "1111111111111111111111111111111111111111"
	tipBeta     = "2222222222222222222222222222222222222222"
	tipMergedM  = "3333333333333333333333333333333333333333"
	tipMergedB  = "4444444444444444444444444444444444444444"
	tipUnmerged = "5555555555555555555555555555555555555555"
	tipOrphan   = "6666666666666666666666666666666666666666"
	tipMissing  = "7777777777777777777777777777777777777777"
	tipBackup   = "8888888888888888888888888888888888888888"
	tipLive     = "9999999999999999999999999999999999999999"
)

func fixtureHeads() string {
	var b strings.Builder
	for _, line := range []struct{ oid, ref string }{
		{tipMain, "refs/heads/main"},
		{tipBeta, "refs/heads/beta"},
		{tipMergedM, "refs/heads/fix/merged-main"},
		{tipMergedB, "refs/heads/fix/merged-beta"},
		{tipUnmerged, "refs/heads/fix/unmerged"},
		{tipOrphan, "refs/heads/fix/orphan"},
		{tipMissing, "refs/heads/fix/missing-object"},
		{tipBackup, "refs/heads/backup/old"},
		{tipLive, "refs/heads/live/prod"},
	} {
		b.WriteString(line.oid + "\t" + line.ref + "\n")
	}
	return b.String()
}

func TestInventoryClassifiesWithoutFetching(t *testing.T) {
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
		common: map[string]bool{
			tipMain + " " + tipMain:     true,
			tipBeta + " " + tipBeta:     true,
			tipUnmerged + " " + tipMain: true,
		},
	}
	res, err := Inventory(context.Background(), Options{
		Dir: "/work/repo", Remote: "origin", Repo: "bridge",
		Bases: []string{"main", "beta"}, Runner: r,
	})
	if err != nil {
		t.Fatalf("Inventory: %v", err)
	}
	if res.Status != StatusPartial || res.ExitCode() != 4 {
		t.Fatalf("partial evidence must exit 4: status=%s exit=%d", res.Status, res.ExitCode())
	}
	want := map[string]string{
		"main": ClassProtected, "beta": ClassProtected,
		"backup/old": ClassProtected, "live/prod": ClassProtected,
		"fix/merged-main": ClassMergedNotDeleted, "fix/merged-beta": ClassMergedNotDeleted,
		"fix/unmerged":       ClassUnmerged,
		"fix/orphan":         ClassOrphan,
		"fix/missing-object": ClassUnknown,
	}
	got := map[string]string{}
	for _, e := range res.Entries {
		got[e.Branch] = e.Class
	}
	for branch, class := range want {
		if got[branch] != class {
			t.Fatalf("%s class = %q, want %q (all=%v)", branch, got[branch], class, got)
		}
	}
	for branch := range want {
		if _, ok := got[branch]; !ok {
			t.Fatalf("missing entry for %s", branch)
		}
	}
	if res.Counts[ClassProtected] != 4 || res.Counts[ClassMergedNotDeleted] != 2 ||
		res.Counts[ClassUnmerged] != 1 || res.Counts[ClassOrphan] != 1 || res.Counts[ClassUnknown] != 1 {
		t.Fatalf("counts = %+v", res.Counts)
	}
	for _, call := range r.calls {
		switch call[0] {
		case "ls-remote", "cat-file", "merge-base", "rev-list":
		default:
			t.Fatalf("inventory must never mutate or fetch: %v", call)
		}
		if call[0] == "ls-remote" && (len(call) < 3 || call[1] != "--heads") {
			t.Fatalf("inventory must use one heads snapshot: %v", call)
		}
	}
	if strings.Count(strings.Join(flatten(r.calls), "\n"), "ls-remote") != 1 {
		t.Fatalf("expected exactly one ls-remote call: %v", r.calls)
	}
}

func TestInventoryMissingBaseIsUnknownNotOrphan(t *testing.T) {
	r := &fakeRunner{
		t: t,
		heads: tipMain + "\trefs/heads/main\n" +
			tipBeta + "\trefs/heads/beta\n" +
			tipUnmerged + "\trefs/heads/fix/topic\n",
		present:  map[string]bool{tipMain: true, tipUnmerged: true},
		ancestor: map[string]bool{tipMain + " " + tipMain: true},
		common:   map[string]bool{tipMain + " " + tipMain: true},
	}
	res, err := Inventory(context.Background(), Options{
		Dir: "/work/repo", Remote: "origin", Bases: []string{"main", "beta"}, Runner: r,
	})
	if err != nil {
		t.Fatalf("Inventory: %v", err)
	}
	if res.Bases[1].Status != BaseStatusObjectMissing {
		t.Fatalf("beta base = %+v, want object-missing", res.Bases[1])
	}
	for _, e := range res.Entries {
		if e.Branch == "fix/topic" && e.Class != ClassUnknown {
			t.Fatalf("missing base must make the branch UNKNOWN, got %+v", e)
		}
	}
	if res.ExitCode() != 4 {
		t.Fatalf("exit = %d, want 4", res.ExitCode())
	}
}

func flatten(calls [][]string) []string {
	out := make([]string, 0, len(calls))
	for _, c := range calls {
		out = append(out, strings.Join(c, " "))
	}
	return out
}
