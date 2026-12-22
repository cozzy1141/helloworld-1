package branchcleanup

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Ancestry-preserving source cleanup.
//
// A merge lane may rebase a source branch onto the integration branch before
// merging it. The merged (rewritten) tip is then contained in the integration
// branch, but the original remote source tip is not, so the broker's live
// ancestry proof refuses the post-merge delete even though the source work is
// already integrated.
//
// Preserve does not weaken that proof. It records the original source tip as
// an extra (ancestry-only) merge parent on the integration branch, with the
// integration tree unchanged. The broker still proves real ancestry before it
// deletes anything. Before doing that, Preserve proves that every source
// commit is already represented by patch in the rewritten tip (git cherry);
// callers cannot turn an arbitrary branch into an ancestor by assertion.
//
// Records are append-only JSONL: Preserve is the writer, ReadPreserveRecords
// is the reader, and ReconcilePreserve compares recorded intent with live
// remote refs (the accounting pass).

const (
	// Preserve statuses (stable CLI/JSON output).
	StatusPreserveAlreadyMerged = "already-merged"
	StatusPreserveSourceAbsent  = "source-absent"
	StatusPreservePlanned       = "planned"
	StatusPreserveApplied       = "preserved"
	StatusPreserveRefused       = "refused"
	StatusPreserveError         = "error"

	// Record kinds written to the JSONL ledger.
	RecordKindPreservePlanned = "merge-preserve-planned"
	RecordKindPreserveApplied = "merge-preserve-applied"

	// Reconcile entry statuses.
	StatusPreserveReconcileResolved  = "resolved"
	StatusPreserveReconcileDeletable = "deletable"
	StatusPreserveReconcilePending   = "pending"
	StatusPreserveReconcileStale     = "stale"
	StatusPreserveReconcileError     = "error"
)

// PreserveOptions configures Preserve.
type PreserveOptions struct {
	Dir            string
	Remote         string
	SourceBranch   string
	IntegrationRef string
	// RewrittenHead is the rebased tip that the merge lane actually merged
	// into the integration branch. It must be contained in the live
	// integration tip and every source commit must be patch-equivalent to it.
	RewrittenHead string
	// Apply pushes the ancestry-only merge commit. Without it Preserve only
	// plans (and optionally records the plan).
	Apply      bool
	RecordPath string
	Runner     Runner
}

// PreserveResult is the machine-readable outcome of one Preserve call.
type PreserveResult struct {
	Status         string `json:"status"`
	OK             bool   `json:"ok"`
	Remote         string `json:"remote"`
	SourceRef      string `json:"source_ref"`
	SourceTip      string `json:"source_tip,omitempty"`
	IntegrationRef string `json:"integration_ref"`
	IntegrationTip string `json:"integration_tip,omitempty"`
	RewrittenHead  string `json:"rewritten_head,omitempty"`
	PatchesApplied bool   `json:"patches_applied,omitempty"`
	MergeCommit    string `json:"merge_commit,omitempty"`
	AfterTip       string `json:"after_tip,omitempty"`
	Applied        bool   `json:"applied"`
	RecordPath     string `json:"record_path,omitempty"`
	Reason         string `json:"reason,omitempty"`
	Output         string `json:"output,omitempty"`
}

// ExitCode maps a Preserve result to the CLI contract: 0 planned/applied/no-op,
// 2 refused, 1 hard error.
func (r PreserveResult) ExitCode() int {
	switch r.Status {
	case StatusPreserveAlreadyMerged, StatusPreserveSourceAbsent, StatusPreservePlanned, StatusPreserveApplied:
		return ExitOK
	case StatusPreserveRefused:
		return ExitRefused
	default:
		return ExitError
	}
}

// PreserveRecord is one append-only JSONL accounting entry.
type PreserveRecord struct {
	At             string `json:"at"`
	Kind           string `json:"kind"`
	Status         string `json:"status"`
	Remote         string `json:"remote"`
	SourceRef      string `json:"source_ref"`
	SourceTip      string `json:"source_tip"`
	RewrittenHead  string `json:"rewritten_head"`
	IntegrationRef string `json:"integration_ref"`
	BeforeTip      string `json:"before_tip"`
	MergeCommit    string `json:"merge_commit,omitempty"`
	AfterTip       string `json:"after_tip,omitempty"`
	Reason         string `json:"reason,omitempty"`
}

// Preserve plans or applies the ancestry-preserving merge-parent cut.
func Preserve(ctx context.Context, opts PreserveOptions) (PreserveResult, error) {
	remote := strings.TrimSpace(opts.Remote)
	if remote == "" {
		remote = DefaultRemote
	}
	if strings.HasPrefix(remote, "-") || strings.ContainsAny(remote, " \t\r\n") {
		return PreserveResult{}, fmt.Errorf("invalid remote %q", remote)
	}
	sourceRef, sourceBranch, err := normalizeSourceBranch(opts.SourceBranch)
	if err != nil {
		return PreserveResult{}, err
	}
	pushRef := normalizePreserveIntegrationRef(opts.IntegrationRef, remote)
	if pushRef == "" {
		return PreserveResult{}, fmt.Errorf("integration ref must be a branch under refs/heads/")
	}
	res := PreserveResult{
		Remote: remote, SourceRef: sourceRef, IntegrationRef: pushRef,
		RewrittenHead: strings.TrimSpace(opts.RewrittenHead), RecordPath: strings.TrimSpace(opts.RecordPath),
	}
	refuse := func(reason string) (PreserveResult, error) {
		res.Status = StatusPreserveRefused
		res.OK = false
		res.Reason = reason
		return res, nil
	}
	if sourceRef == pushRef {
		return refuse("source ref is the integration target")
	}
	if protectedBranch(sourceBranch, sourceRef, nil) {
		return refuse("protected source branch (main/master/beta/backup/live)")
	}
	if branch := strings.TrimPrefix(pushRef, "refs/heads/"); branch == "main" || branch == "master" {
		return refuse("refusing to add ancestry parents to trunk branch " + pushRef)
	}
	runner := opts.Runner
	if runner == nil {
		runner = GitRunner{}
	}
	run := func(args ...string) CmdResult { return runner.Run(ctx, opts.Dir, args...) }
	fail := func(reason string, out CmdResult) (PreserveResult, error) {
		res.Status = StatusPreserveError
		res.OK = false
		res.Reason = reason
		res.Output = sanitizeOutput(joinOutput(out))
		return res, fmt.Errorf("%s: %s", reason, strings.TrimSpace(res.Output))
	}

	// Live source. An absent ref means cleanup already succeeded.
	src := run("ls-remote", "--heads", remote, sourceRef)
	if src.ExitCode != 0 {
		return fail("git ls-remote source failed", src)
	}
	res.SourceTip = parseLSRemoteTip(src.Stdout, sourceRef)
	if res.SourceTip == "" {
		res.Status = StatusPreserveSourceAbsent
		res.OK = true
		res.Reason = "source ref is no longer advertised; nothing to preserve"
		return res, nil
	}

	// Live integration target, never a stale local ref.
	integ := run("ls-remote", "--heads", remote, pushRef)
	if integ.ExitCode != 0 {
		return fail("git ls-remote integration failed", integ)
	}
	res.IntegrationTip = parseLSRemoteTip(integ.Stdout, pushRef)
	if res.IntegrationTip == "" {
		return fail("integration ref is not advertised by the remote", integ)
	}

	anc := run("merge-base", "--is-ancestor", res.SourceTip, res.IntegrationTip)
	if anc.ExitCode != 0 && anc.ExitCode != 1 {
		// Missing objects in a shallow/other checkout: fetch the exact live
		// tips once, then retry. No local branch is modified.
		fetched := run("fetch", "--no-tags", remote, pushRef, sourceRef)
		if fetched.ExitCode == 0 {
			anc = run("merge-base", "--is-ancestor", res.SourceTip, res.IntegrationTip)
		} else {
			anc = fetched
		}
	}
	switch anc.ExitCode {
	case 0:
		res.Status = StatusPreserveAlreadyMerged
		res.OK = true
		res.Reason = "source tip is already an ancestor of the live integration tip"
		return res, nil
	case 1:
		// Rewritten-merged candidate: keep checking.
	default:
		return fail("git merge-base --is-ancestor failed", anc)
	}

	if res.RewrittenHead == "" {
		return refuse("rewritten head is required when the source tip is not an ancestor")
	}
	rew := run("rev-parse", "--verify", "--quiet", res.RewrittenHead+"^{commit}")
	if rew.ExitCode != 0 {
		return refuse("rewritten head is not available locally: " + res.RewrittenHead)
	}
	res.RewrittenHead = firstNonEmptyLine(rew.Stdout)
	rewAnc := run("merge-base", "--is-ancestor", res.RewrittenHead, res.IntegrationTip)
	if rewAnc.ExitCode == 1 {
		return refuse("rewritten head is not contained in the live integration tip")
	}
	if rewAnc.ExitCode != 0 {
		return fail("git merge-base --is-ancestor rewritten failed", rewAnc)
	}

	// Patch-equivalence proof: every source commit must already be applied in
	// the rewritten tip. Merge commits cannot be proven this way and are
	// refused rather than guessed.
	merges := run("rev-list", "--merges", res.SourceTip, "--not", res.RewrittenHead)
	if merges.ExitCode != 0 {
		return fail("git rev-list --merges failed", merges)
	}
	if strings.TrimSpace(merges.Stdout) != "" {
		return refuse("source range contains merge commits; patch equivalence is not provable")
	}
	cherry := run("cherry", res.RewrittenHead, res.SourceTip)
	if cherry.ExitCode != 0 {
		return fail("git cherry failed", cherry)
	}
	var unapplied []string
	for _, line := range strings.Split(cherry.Stdout, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "+") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) > 1 {
			unapplied = append(unapplied, fields[1])
		} else {
			unapplied = append(unapplied, line)
		}
	}
	if len(unapplied) > 0 {
		return refuse(fmt.Sprintf("%d source commit(s) are not patch-equivalent in the rewritten head (first %s)",
			len(unapplied), unapplied[0]))
	}
	res.PatchesApplied = true

	tree := run("rev-parse", res.IntegrationTip+"^{tree}")
	if tree.ExitCode != 0 {
		return fail("git rev-parse integration tree failed", tree)
	}
	msg := fmt.Sprintf("preserve source ancestry for cleanup\n\nsource: %s %s\nrewritten-merged: %s\n\nAncestry-only merge parent; tree is the integration tree.",
		sourceRef, res.SourceTip, res.RewrittenHead)
	commit := run("commit-tree", firstNonEmptyLine(tree.Stdout),
		"-p", res.IntegrationTip, "-p", res.SourceTip, "-m", msg)
	if commit.ExitCode != 0 {
		return fail("git commit-tree failed", commit)
	}
	res.MergeCommit = firstNonEmptyLine(commit.Stdout)

	rec := PreserveRecord{
		At: time.Now().UTC().Format(time.RFC3339), Remote: remote,
		SourceRef: sourceRef, SourceTip: res.SourceTip, RewrittenHead: res.RewrittenHead,
		IntegrationRef: pushRef, BeforeTip: res.IntegrationTip, MergeCommit: res.MergeCommit,
	}
	if !opts.Apply {
		rec.Kind, rec.Status = RecordKindPreservePlanned, StatusPreservePlanned
		if err := appendPreserveRecord(res.RecordPath, rec); err != nil {
			return fail("record preserve plan failed", CmdResult{Err: err.Error()})
		}
		res.Status = StatusPreservePlanned
		res.OK = true
		res.Reason = "plan only; rerun with -apply to push the ancestry-only merge parent"
		return res, nil
	}

	push := run("push", remote, res.MergeCommit+":"+pushRef)
	if push.ExitCode != 0 {
		return fail("git push ancestry-only merge failed", push)
	}
	verify := run("ls-remote", "--heads", remote, pushRef)
	if verify.ExitCode != 0 {
		return fail("git ls-remote verification failed", verify)
	}
	res.AfterTip = parseLSRemoteTip(verify.Stdout, pushRef)
	if res.AfterTip != res.MergeCommit {
		return fail("integration tip did not move to the ancestry-only merge commit",
			CmdResult{Stdout: verify.Stdout, Stderr: verify.Stderr})
	}
	rec.Kind, rec.Status, rec.AfterTip = RecordKindPreserveApplied, StatusPreserveApplied, res.AfterTip
	if err := appendPreserveRecord(res.RecordPath, rec); err != nil {
		return fail("record preserve result failed", CmdResult{Err: err.Error()})
	}
	res.Applied = true
	res.Status = StatusPreserveApplied
	res.OK = true
	return res, nil
}

func normalizePreserveIntegrationRef(raw, remote string) string {
	ref := normalizeIntegrationRef(raw, remote)
	if strings.HasPrefix(ref, "refs/heads/") {
		return ref
	}
	if h := integrationRemoteRef(ref, remote); h != "" {
		return h
	}
	return ""
}

func appendPreserveRecord(path string, rec PreserveRecord) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil
	}
	if dir := filepath.Dir(path); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return fmt.Errorf("preserve record: create %s: %w", dir, err)
		}
	}
	line, err := json.Marshal(rec)
	if err != nil {
		return fmt.Errorf("preserve record: marshal: %w", err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return fmt.Errorf("preserve record: open %s: %w", path, err)
	}
	defer f.Close()
	if _, err := f.Write(append(line, '\n')); err != nil {
		return fmt.Errorf("preserve record: write %s: %w", path, err)
	}
	return nil
}

// ReadPreserveRecords is the reader for the append-only JSONL ledger. A
// missing file is an empty ledger (the first run has nothing to read).
func ReadPreserveRecords(path string) ([]PreserveRecord, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, fmt.Errorf("record path is required")
	}
	f, err := os.Open(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("preserve record: open %s: %w", path, err)
	}
	defer f.Close()
	var out []PreserveRecord
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	lineNo := 0
	for sc.Scan() {
		lineNo++
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var rec PreserveRecord
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			return nil, fmt.Errorf("preserve record: %s:%d: %w", path, lineNo, err)
		}
		out = append(out, rec)
	}
	if err := sc.Err(); err != nil {
		return nil, fmt.Errorf("preserve record: read %s: %w", path, err)
	}
	return out, nil
}

// PreserveReconcileOptions configures ReconcilePreserve.
type PreserveReconcileOptions struct {
	Dir        string
	Remote     string
	RecordPath string
	Runner     Runner
}

// PreserveReconcileEntry compares one recorded preserve intent with live refs.
type PreserveReconcileEntry struct {
	SourceRef      string `json:"source_ref"`
	IntegrationRef string `json:"integration_ref"`
	SourceTip      string `json:"source_tip,omitempty"`
	IntegrationTip string `json:"integration_tip,omitempty"`
	RecordedMerge  string `json:"recorded_merge,omitempty"`
	SourcePresent  bool   `json:"source_present"`
	SourceAncestor bool   `json:"source_ancestor"`
	MergeInTarget  bool   `json:"merge_in_target"`
	Status         string `json:"status"`
	Reason         string `json:"reason,omitempty"`
}

// PreserveReconcileResult is the accounting view of the ledger against remotes.
type PreserveReconcileResult struct {
	Status     string                   `json:"status"`
	OK         bool                     `json:"ok"`
	RecordPath string                   `json:"record_path"`
	Entries    []PreserveReconcileEntry `json:"entries"`
	Pending    []string                 `json:"pending,omitempty"`
	Errors     []string                 `json:"errors,omitempty"`
}

// ExitCode maps reconcile to the CLI contract: 0 resolved/deletable,
// 4 still pending, 1 error.
func (r PreserveReconcileResult) ExitCode() int {
	if r.OK {
		return ExitOK
	}
	if len(r.Errors) > 0 {
		return ExitError
	}
	return ExitPending
}

// ReconcilePreserve re-reads the live refs for the latest applied record of
// each source/integration pair and classifies it as resolved (source gone),
// deletable (source still present and now an ancestor), pending, or stale.
func ReconcilePreserve(ctx context.Context, opts PreserveReconcileOptions) (PreserveReconcileResult, error) {
	records, err := ReadPreserveRecords(opts.RecordPath)
	if err != nil {
		return PreserveReconcileResult{}, err
	}
	remote := strings.TrimSpace(opts.Remote)
	if remote == "" {
		remote = DefaultRemote
	}
	runner := opts.Runner
	if runner == nil {
		runner = GitRunner{}
	}
	run := func(args ...string) CmdResult { return runner.Run(ctx, opts.Dir, args...) }
	res := PreserveReconcileResult{RecordPath: strings.TrimSpace(opts.RecordPath), OK: true, Entries: []PreserveReconcileEntry{}}
	latest := map[string]PreserveRecord{}
	var order []string
	for _, rec := range records {
		if rec.Kind != RecordKindPreserveApplied {
			continue
		}
		key := rec.SourceRef + "\x00" + rec.IntegrationRef
		if _, ok := latest[key]; !ok {
			order = append(order, key)
		}
		latest[key] = rec
	}
	for _, key := range order {
		rec := latest[key]
		entry := PreserveReconcileEntry{
			SourceRef: rec.SourceRef, IntegrationRef: rec.IntegrationRef, RecordedMerge: rec.MergeCommit,
		}
		src := run("ls-remote", "--heads", remote, rec.SourceRef)
		if src.ExitCode != 0 {
			entry.Status = StatusPreserveReconcileError
			entry.Reason = "ls-remote source failed"
			res.Errors = append(res.Errors, rec.SourceRef+": "+entry.Reason)
			res.Entries = append(res.Entries, entry)
			continue
		}
		entry.SourceTip = parseLSRemoteTip(src.Stdout, rec.SourceRef)
		entry.SourcePresent = entry.SourceTip != ""
		integ := run("ls-remote", "--heads", remote, rec.IntegrationRef)
		if integ.ExitCode != 0 {
			entry.Status = StatusPreserveReconcileError
			entry.Reason = "ls-remote integration failed"
			res.Errors = append(res.Errors, rec.IntegrationRef+": "+entry.Reason)
			res.Entries = append(res.Entries, entry)
			continue
		}
		entry.IntegrationTip = parseLSRemoteTip(integ.Stdout, rec.IntegrationRef)
		if rec.MergeCommit != "" && entry.IntegrationTip != "" {
			mb := run("merge-base", "--is-ancestor", rec.MergeCommit, entry.IntegrationTip)
			entry.MergeInTarget = mb.ExitCode == 0
		}
		if !entry.SourcePresent {
			entry.Status = StatusPreserveReconcileResolved
			entry.Reason = "source ref is gone"
			res.Entries = append(res.Entries, entry)
			continue
		}
		anc := run("merge-base", "--is-ancestor", entry.SourceTip, entry.IntegrationTip)
		entry.SourceAncestor = anc.ExitCode == 0
		switch {
		case entry.SourceAncestor && entry.MergeInTarget:
			entry.Status = StatusPreserveReconcileDeletable
			entry.Reason = "source tip is an ancestor of the live integration tip; cleanup may delete it"
		case !entry.MergeInTarget:
			entry.Status = StatusPreserveReconcileStale
			entry.Reason = "recorded ancestry merge is no longer contained in the live integration tip; re-run preserve"
			res.Pending = append(res.Pending, rec.SourceRef+": stale")
			res.OK = false
		default:
			entry.Status = StatusPreserveReconcilePending
			entry.Reason = "recorded merge is present but the live source tip is not an ancestor (source moved after preserve); re-run preserve"
			res.Pending = append(res.Pending, rec.SourceRef+": pending")
			res.OK = false
		}
		res.Entries = append(res.Entries, entry)
	}
	switch {
	case len(res.Errors) > 0:
		res.Status, res.OK = StatusPreserveReconcileError, false
	case !res.OK:
		res.Status = StatusPreserveReconcilePending
	case len(res.Entries) == 0:
		res.Status = "empty"
	default:
		allResolved := true
		for _, entry := range res.Entries {
			if entry.Status == StatusPreserveReconcileDeletable {
				allResolved = false
			} else if entry.Status != StatusPreserveReconcileResolved {
				allResolved = false
			}
		}
		if allResolved {
			res.Status = StatusPreserveReconcileResolved
		} else {
			res.Status = StatusPreserveReconcileDeletable
		}
	}
	return res, nil
}
