package main

// bridge branch inventory
//
// Read-only shadow inventory: one ls-remote snapshot, then only local objects
// for ancestry/common-ancestor checks. It never fetches a branch object, never
// pushes and never deletes. This is the inventory slice used before broker
// delete gates are allowed to act; a shadow verdict is not delete authority.

import (
	"context"
	"flag"
	"fmt"
	"io"
	"sort"
	"strings"

	"github.com/stickland1101/bridge/internal/branchcleanup"
	"github.com/stickland1101/bridge/internal/branchinventory"
)

func branchInventoryMain(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("branch inventory", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("dir", ".", "git checkout directory")
	remote := fs.String("remote", branchcleanup.DefaultRemote, "git remote name")
	repo := fs.String("repo", "", "repo scope for naming-policy protection (owner/name or name)")
	format := fs.String("format", "summary", "output format: summary|json|tsv")
	var bases csvFlag
	fs.Var(&bases, "base", "integration base branch (repeatable, comma-separated; default main,beta)")
	var keep csvFlag
	fs.Var(&keep, "keep", "extra protected branch names/globs (repeatable, comma-separated)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "unexpected arguments: %s\n", strings.Join(fs.Args(), " "))
		branchUsage(stderr)
		return 2
	}
	switch *format {
	case "summary", "json", "tsv":
	default:
		fmt.Fprintf(stderr, "invalid -format %q (want summary|json|tsv)\n", *format)
		return 2
	}
	baseList := []string(bases)
	if len(baseList) == 0 {
		baseList = []string{"main", "beta"}
	}
	res, err := branchinventory.Inventory(context.Background(), branchinventory.Options{
		Dir: *dir, Remote: *remote, Repo: *repo,
		Bases: baseList, KeepPatterns: []string(keep),
	})
	if err != nil {
		if *format == "json" {
			writeJSON(stdout, map[string]any{"ok": false, "error": err.Error()})
		} else {
			fmt.Fprintf(stderr, "bridge branch inventory: %v\n", err)
		}
		return 1
	}
	switch *format {
	case "json":
		writeJSON(stdout, res)
	case "tsv":
		printBranchInventoryTSV(stdout, res)
	default:
		printBranchInventorySummary(stdout, res)
	}
	return res.ExitCode()
}

func printBranchInventorySummary(w io.Writer, res branchinventory.Result) {
	fmt.Fprintf(w, "status: %s\n", res.Status)
	fmt.Fprintf(w, "remote: %s\n", res.Remote)
	fmt.Fprintf(w, "heads: %d\n", res.Heads)
	for _, b := range res.Bases {
		fmt.Fprintf(w, "base: %s tip=%s status=%s", b.Ref, b.Tip, b.Status)
		if b.Reason != "" {
			fmt.Fprintf(w, " reason=%s", b.Reason)
		}
		fmt.Fprintln(w)
	}
	for _, class := range []string{
		branchinventory.ClassProtected,
		branchinventory.ClassMergedNotDeleted,
		branchinventory.ClassOrphan,
		branchinventory.ClassUnmerged,
		branchinventory.ClassUnknown,
	} {
		fmt.Fprintf(w, "%s: %d\n", class, res.Counts[class])
	}
	if res.Unknown > 0 {
		reasons := map[string]int{}
		for _, e := range res.Entries {
			if e.Class == branchinventory.ClassUnknown {
				reasons[e.Reason]++
			}
		}
		keys := make([]string, 0, len(reasons))
		for k := range reasons {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			fmt.Fprintf(w, "unknown_reason: %s=%d\n", k, reasons[k])
		}
	}
}

func printBranchInventoryTSV(w io.Writer, res branchinventory.Result) {
	fmt.Fprintln(w, "class\tbranch\ttip\tobject_present\tmerged_into\tcommon_with\treason")
	for _, e := range res.Entries {
		fmt.Fprintf(w, "%s\t%s\t%s\t%t\t%s\t%s\t%s\n",
			e.Class, e.Branch, e.Tip, e.ObjectPresent,
			strings.Join(e.MergedInto, ","), strings.Join(e.CommonWith, ","), e.Reason)
	}
}
