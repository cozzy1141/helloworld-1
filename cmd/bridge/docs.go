package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/docbundle"
	"github.com/stickland1101/bridge/internal/trunkdocs"
)

// cmdDocs owns the documentation surfaces:
//
//	bridge docs bundle ...   executor-guide lease bundle
//	bridge docs gate ...     machine-checked docs-only light merge gate
//	bridge docs index ...    single-writer frontmatter index (+lag metrics)
//	bridge docs number ...   DB-backed ADR/RFC number reservation
func cmdDocs(args []string) {
	const usage = "用法: bridge docs <bundle|gate|index|number> ..."
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	switch args[0] {
	case "bundle":
		cmdDocsBundle(args[1:])
	case "gate":
		if code := cmdDocsGate(args[1:]); code != 0 {
			os.Exit(code)
		}
	case "index":
		cmdDocsIndex(args[1:])
	case "number":
		cmdDocsNumber(args[1:])
	default:
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
}

// cmdDocsBundle 生成 execution-path 文档的租约可见 bundle。
//
//	bridge docs bundle [-dir docs/executor-guides] [-out DIR] [-prefix PATH] [-json]
//
// 不带 -out 时只打印 manifest（便于 keeper 在渲染 bootstrap 前先核对）；
// 带 -out 时把 Markdown 文件按 logicalPath 复制到目标目录，并在根目录写
// manifest.json。后者正是 staging bundle 可直接消费的形状。
func cmdDocsBundle(args []string) {
	fs := flag.NewFlagSet("docs bundle", flag.ExitOnError)
	dir := fs.String("dir", docbundle.DefaultPrefix, "executor guides 源目录")
	out := fs.String("out", "", "输出目录（空=只打印 manifest）")
	prefix := fs.String("prefix", docbundle.DefaultPrefix, "manifest 逻辑前缀")
	jsonOut := fs.Bool("json", false, "打印完整 manifest JSON")
	fs.Parse(args)

	m, err := docbundle.Build(*dir, docbundle.Options{Prefix: *prefix})
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge docs bundle: %v\n", err)
		os.Exit(1)
	}
	if *out != "" {
		if err := docbundle.WriteDir(*dir, *out, m); err != nil {
			fmt.Fprintf(os.Stderr, "bridge docs bundle: %v\n", err)
			os.Exit(1)
		}
	}
	if *jsonOut || *out == "" {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(m); err != nil {
			fmt.Fprintf(os.Stderr, "bridge docs bundle: %v\n", err)
			os.Exit(1)
		}
		return
	}
	fmt.Printf("docs bundle: %d files -> %s\n", len(m.Files), *out)
	fmt.Printf("manifest: %s/%s\n", *out, docbundle.ManifestFile)
	for _, f := range m.Files {
		fmt.Printf("  %s (%d bytes, %s)\n", f.LogicalPath, f.Size, f.SHA256[:12])
	}
}

func gitOut(repo string, args ...string) ([]byte, error) {
	full := append([]string{"-C", repo}, args...)
	cmd := exec.Command("git", full...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return out, nil
}

// docsChanges parses `git diff --name-status -M -z merge-base...head`.
func docsChanges(repo, base, head string) ([]trunkdocs.Change, string, error) {
	mbRaw, err := gitOut(repo, "merge-base", base, head)
	if err != nil {
		return nil, "", err
	}
	mb := strings.TrimSpace(string(mbRaw))
	if mb == "" {
		return nil, "", fmt.Errorf("no merge-base for %s and %s", base, head)
	}
	raw, err := gitOut(repo, "diff", "--name-status", "-M", "-z", mb+"..."+head)
	if err != nil {
		return nil, "", err
	}
	tokens := strings.Split(string(raw), "\x00")
	var changes []trunkdocs.Change
	for i := 0; i < len(tokens); {
		st := tokens[i]
		if st == "" {
			i++
			continue
		}
		code := st[0]
		if code == 'R' || code == 'C' {
			if i+2 >= len(tokens) {
				return nil, "", fmt.Errorf("truncated rename entry")
			}
			changes = append(changes, trunkdocs.Change{Status: code, OldPath: tokens[i+1], Path: tokens[i+2]})
			i += 3
			continue
		}
		if i+1 >= len(tokens) {
			return nil, "", fmt.Errorf("truncated diff entry")
		}
		changes = append(changes, trunkdocs.Change{Status: code, Path: tokens[i+1]})
		i += 2
	}
	return changes, mb, nil
}

// docsTree builds the post-image path set from `git ls-tree -r -t -z`.
func docsTree(repo, head string) (trunkdocs.Tree, error) {
	raw, err := gitOut(repo, "ls-tree", "-r", "-t", "-z", "--full-tree", head)
	if err != nil {
		return nil, err
	}
	tree := trunkdocs.Tree{}
	for _, rec := range strings.Split(string(raw), "\x00") {
		if rec == "" {
			continue
		}
		meta, p, ok := strings.Cut(rec, "\t")
		if !ok {
			continue
		}
		fields := strings.Fields(meta)
		if len(fields) < 2 {
			continue
		}
		tree.Add(p, fields[1] == "tree")
	}
	return tree, nil
}

func docsFileContent(repo, head, p string) ([]byte, error) {
	return gitOut(repo, "cat-file", "blob", head+":"+p)
}

// docsBranchAge is the age of the lane's own work, not the age of the base:
// it starts at the oldest commit unique to mergeBase..head. A branch with no
// unique commits is zero seconds old.
func docsBranchAge(repo, mergeBase, head string) (time.Duration, error) {
	raw, err := gitOut(repo, "rev-list", "--reverse", mergeBase+".."+head)
	if err != nil {
		return 0, err
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return 0, nil
	}
	tsRaw, err := gitOut(repo, "show", "-s", "--format=%ct", fields[0])
	if err != nil {
		return 0, err
	}
	sec, err := strconv.ParseInt(strings.TrimSpace(string(tsRaw)), 10, 64)
	if err != nil {
		return 0, err
	}
	age := time.Since(time.Unix(sec, 0))
	if age < 0 {
		age = 0
	}
	return age, nil
}

// runDocsGate computes the decision from the real merge-base diff. It never
// consults -lane-claim/-task-class for the verdict; they are recorded as
// ignored claims.
func runDocsGate(args []string) (trunkdocs.Decision, int, error) {
	fs := flag.NewFlagSet("docs gate", flag.ContinueOnError)
	dir := fs.String("dir", ".", "repository directory")
	base := fs.String("base", "origin/beta", "integration base ref")
	head := fs.String("head", "HEAD", "candidate head")
	claim := fs.String("lane-claim", "", "lane self report (recorded, never trusted)")
	taskClass := fs.String("task-class", "", "lane task_class (recorded, never trusted)")
	jsonOut := fs.Bool("json", false, "print the decision as JSON")
	if err := fs.Parse(args); err != nil {
		return trunkdocs.Decision{}, 2, err
	}
	if fs.NArg() != 0 {
		return trunkdocs.Decision{}, 2, fmt.Errorf("unexpected arguments: %v", fs.Args())
	}
	repo, err := filepath.Abs(*dir)
	if err != nil {
		return trunkdocs.Decision{}, 2, err
	}
	changes, mb, err := docsChanges(repo, *base, *head)
	if err != nil {
		return trunkdocs.Decision{}, 2, err
	}
	tree, err := docsTree(repo, *head)
	if err != nil {
		return trunkdocs.Decision{}, 2, err
	}
	files := map[string][]byte{}
	for _, ch := range changes {
		if ch.Status != 'A' && ch.Status != 'M' {
			continue
		}
		if _, ok := trunkdocs.KindForPath(ch.Path); !ok {
			continue
		}
		content, err := docsFileContent(repo, *head, ch.Path)
		if err != nil {
			// Leave it absent: the gate reports content-unavailable instead of
			// guessing an empty file.
			continue
		}
		files[ch.Path] = content
	}
	age, err := docsBranchAge(repo, mb, *head)
	if err != nil {
		return trunkdocs.Decision{}, 2, err
	}
	dec := trunkdocs.Evaluate(trunkdocs.Input{
		Changes: changes, Files: files, Tree: tree, BranchAge: age,
		LaneClaim: *claim, LaneTaskClass: *taskClass,
	})
	if *jsonOut {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(dec)
	} else {
		fmt.Printf("DOCS_GATE=%s machine=%t merge_base=%s\n", strings.ToUpper(string(dec.Verdict)), dec.Machine, mb)
		for _, c := range dec.Checks {
			fmt.Printf("  check %-18s ok=%-5t %s\n", c.Name, c.OK, c.Detail)
		}
		for _, r := range dec.Reasons {
			fmt.Printf("  reason %s\n", r)
		}
		for _, c := range dec.IgnoredClaims {
			fmt.Printf("  ignored %s\n", c)
		}
	}
	code := 0
	switch dec.Verdict {
	case trunkdocs.VerdictDowngrade:
		code = 3
	case trunkdocs.VerdictReject:
		code = 4
	}
	return dec, code, nil
}

func cmdDocsGate(args []string) int {
	dec, code, err := runDocsGate(args)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge docs gate: %v\n", err)
		return 2
	}
	if code != 0 {
		fmt.Fprintf(os.Stderr, "bridge docs gate: verdict=%s (rc=%d)\n", dec.Verdict, code)
	}
	return code
}

func docsDBPath(v string) string {
	if strings.TrimSpace(v) == "default" {
		return bridgedb.DefaultPath()
	}
	return strings.TrimSpace(v)
}

func openDocsDB(path string) (*bridgedb.Store, error) {
	return bridgedb.Open(context.Background(), bridgedb.Options{
		Path:       path,
		Role:       "docs-indexer",
		NoRegister: true,
	})
}

func cmdDocsIndex(args []string) {
	fs := flag.NewFlagSet("docs index", flag.ExitOnError)
	dir := fs.String("dir", ".", "repository directory")
	dirsFlag := fs.String("dirs", strings.Join(trunkdocs.DocRoots, ","), "comma-separated docs roots")
	dbFlag := fs.String("db", "", "unified DB path for state/metrics (empty=file only, 'default'=BRIDGE_DB)")
	lock := fs.String("lock", "", "single-writer lock path (default state dir)")
	debounce := fs.Duration("debounce", 2*time.Second, "quiet period for watch mode")
	interval := fs.Duration("interval", 2*time.Second, "poll interval for watch mode")
	watch := fs.Bool("watch", false, "keep running and re-index after changes")
	jsonOut := fs.Bool("json", false, "print JSON")
	fs.Parse(args)
	if fs.NArg() != 0 {
		fmt.Fprintf(os.Stderr, "bridge docs index: unexpected arguments %v\n", fs.Args())
		os.Exit(2)
	}
	root, err := filepath.Abs(*dir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge docs index: %v\n", err)
		os.Exit(1)
	}
	var dirs []string
	for _, d := range strings.Split(*dirsFlag, ",") {
		if d = strings.TrimSpace(d); d != "" {
			dirs = append(dirs, d)
		}
	}
	ix := &trunkdocs.Indexer{
		Root: root, Dirs: dirs, LockPath: *lock,
		Debounce: *debounce,
	}
	if p := docsDBPath(*dbFlag); p != "" {
		store, err := openDocsDB(p)
		if err != nil {
			fmt.Fprintf(os.Stderr, "bridge docs index: open db: %v\n", err)
			os.Exit(1)
		}
		defer store.Close()
		ix.Store = &trunkdocs.SQLIndexStore{DB: store.SQL()}
		ix.Numbers = &trunkdocs.SQLNumberStore{DB: store.SQL()}
	}
	if *watch {
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := ix.Watch(ctx, *interval); err != nil && err != context.Canceled {
			fmt.Fprintf(os.Stderr, "bridge docs index: %v\n", err)
			os.Exit(1)
		}
		return
	}
	run, err := ix.RunOnce(context.Background())
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge docs index: %v\n", err)
		os.Exit(1)
	}
	if *jsonOut {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(run)
		return
	}
	for _, r := range run.Results {
		fmt.Printf("index %s docs=%d problems=%d written=%t debounced=%t hash=%s\n",
			r.IndexPath, r.Docs, r.Problems, r.Written, r.Debounced, r.Hash[:12])
	}
	fmt.Printf("docs index: lag=%s over_sla=%t scan=%s\n", run.Lag, run.OverSLA, run.ScanTime)
}

func cmdDocsNumber(args []string) {
	const usage = "用法: bridge docs number <reserve|claim|list> [-db PATH] [-kind adr|rfc] [-number N] [-path DOC] [-json]"
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	op := args[0]
	fs := flag.NewFlagSet("docs number "+op, flag.ExitOnError)
	dbFlag := fs.String("db", "default", "unified DB path ('default'=BRIDGE_DB)")
	kind := fs.String("kind", "adr", "adr or rfc")
	number := fs.Int("number", 0, "number for claim")
	docPath := fs.String("path", "", "document path")
	jsonOut := fs.Bool("json", false, "print JSON")
	fs.Parse(args[1:])
	if fs.NArg() != 0 {
		fmt.Fprintf(os.Stderr, "bridge docs number: unexpected arguments %v\n", fs.Args())
		os.Exit(2)
	}
	store, err := openDocsDB(docsDBPath(*dbFlag))
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge docs number: open db: %v\n", err)
		os.Exit(1)
	}
	defer store.Close()
	ns := &trunkdocs.SQLNumberStore{DB: store.SQL()}
	k := trunkdocs.Kind(*kind)
	ctx := context.Background()
	switch op {
	case "reserve":
		n, err := ns.Reserve(ctx, k, *docPath)
		if err != nil {
			fmt.Fprintf(os.Stderr, "bridge docs number reserve: %v\n", err)
			os.Exit(1)
		}
		printNumber(*jsonOut, map[string]any{"kind": k, "number": n, "path": *docPath})
	case "claim":
		if err := ns.Claim(ctx, k, *number, *docPath); err != nil {
			fmt.Fprintf(os.Stderr, "bridge docs number claim: %v\n", err)
			os.Exit(1)
		}
		printNumber(*jsonOut, map[string]any{"kind": k, "number": *number, "path": *docPath, "claimed": true})
	case "list":
		rows, err := store.SQL().QueryContext(ctx, `SELECT kind,number,doc_path,reserved_at_ms FROM docs_numbers ORDER BY kind,number`)
		if err != nil {
			fmt.Fprintf(os.Stderr, "bridge docs number list: %v\n", err)
			os.Exit(1)
		}
		defer rows.Close()
		type row struct {
			Kind     string `json:"kind"`
			Number   int    `json:"number"`
			Path     string `json:"path"`
			Reserved int64  `json:"reserved_at_ms"`
		}
		var out []row
		for rows.Next() {
			var r row
			if err := rows.Scan(&r.Kind, &r.Number, &r.Path, &r.Reserved); err != nil {
				fmt.Fprintf(os.Stderr, "bridge docs number list: %v\n", err)
				os.Exit(1)
			}
			out = append(out, r)
		}
		if *jsonOut {
			enc := json.NewEncoder(os.Stdout)
			enc.SetIndent("", "  ")
			_ = enc.Encode(out)
			return
		}
		for _, r := range out {
			fmt.Printf("%s %d %s\n", r.Kind, r.Number, r.Path)
		}
	default:
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
}

func printNumber(jsonOut bool, v map[string]any) {
	if jsonOut {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(v)
		return
	}
	fmt.Printf("%v %v %v\n", v["kind"], v["number"], v["path"])
}
