// Package branchcleanup implements the post-merge source branch cleanup
// protocol.
//
// A merge lane must delete its source branch after the merge lands, then
// verify with ls-remote that the ref is gone. Protected branches (main,
// master, beta, backup/*, live/*) are never deleted. Most lane capabilities
// can create/update refs but cannot delete them (the broker answers
// delete-denied / protected-ref); that is a reportable pending cleanup, not
// a reason to force-push or weaken policy. Hard failures (delete failed,
// verification still sees the ref) are blocking and must be reported through
// lane_notify.
package branchcleanup

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path"
	"regexp"
	"strings"
)

const (
	DefaultRemote         = "origin"
	DefaultIntegrationRef = "refs/heads/beta"
)

// Cleanup statuses. They are written to JSON and are stable CLI output.
const (
	StatusDeleted             = "deleted"
	StatusAlreadyAbsent       = "already-absent"
	StatusSkippedProtected    = "skipped-protected"
	StatusSkippedNotMerged    = "skipped-not-merged"
	StatusPendingDeleteDenied = "pending-delete-denied"
	StatusDeleteFailed        = "delete-failed"
	StatusVerifyFailed        = "verify-failed"
	StatusError               = "error"
)

// Exit codes used by cmd/bridge.
const (
	ExitOK      = 0
	ExitError   = 1
	ExitRefused = 2
	ExitPending = 4
)

// defaultKeepPatterns are short branch names/globs that must never be deleted.
// backup/live cover both the slash namespace and dash-prefixed history.
var defaultKeepPatterns = []string{
	"main",
	"master",
	"beta",
	"backup",
	"backup/*",
	"backup-*",
	"live",
	"live/*",
	"live-*",
}

// CmdResult is one git invocation result. ExitCode is -1 when git could not
// be started at all.
type CmdResult struct {
	Stdout   string
	Stderr   string
	ExitCode int
	Err      string
}

// Runner runs one git command in dir. Tests inject a fake runner; production
// uses GitRunner.
type Runner interface {
	Run(ctx context.Context, dir string, args ...string) CmdResult
}

// GitRunner executes the real git binary without a shell. Credentials are
// supplied by git's configured credential helper, never on argv.
type GitRunner struct {
	GitBin string
}

func (g GitRunner) Run(ctx context.Context, dir string, args ...string) CmdResult {
	bin := g.GitBin
	if bin == "" {
		bin = "git"
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = dir
	var out, errb strings.Builder
	cmd.Stdout = &out
	cmd.Stderr = &errb
	err := cmd.Run()
	res := CmdResult{Stdout: out.String(), Stderr: errb.String()}
	if err == nil {
		return res
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		res.ExitCode = ee.ExitCode()
		return res
	}
	res.ExitCode = -1
	res.Err = err.Error()
	return res
}

// Options configures Cleanup.
type Options struct {
	Dir            string
	Remote         string
	SourceBranch   string
	IntegrationRef string
	// KeepPatterns adds protected branch names/globs to the defaults.
	KeepPatterns []string
	Runner       Runner
}

// Result is the machine-readable outcome of one cleanup attempt.
type Result struct {
	Status         string `json:"status"`
	OK             bool   `json:"ok"`
	Remote         string `json:"remote"`
	SourceBranch   string `json:"source_branch"`
	SourceRef      string `json:"source_ref"`
	IntegrationRef string `json:"integration_ref,omitempty"`
	Protected      bool   `json:"protected,omitempty"`
	Merged         bool   `json:"merged,omitempty"`
	PreDeleteTip   string `json:"pre_delete_tip,omitempty"`
	PostDeleteTip  string `json:"post_delete_tip,omitempty"`
	Deleted        bool   `json:"deleted"`
	VerifiedAbsent bool   `json:"verified_absent"`
	DenialCode     string `json:"denial_code,omitempty"`
	DeleteOutput   string `json:"delete_output,omitempty"`
	ReportMarker   string `json:"report_marker,omitempty"`
	ReportAction   string `json:"report_action,omitempty"`
}

// ExitCode maps a result to the CLI exit contract.
func (r Result) ExitCode() int {
	switch r.Status {
	case StatusDeleted, StatusAlreadyAbsent:
		return ExitOK
	case StatusSkippedProtected, StatusSkippedNotMerged:
		return ExitRefused
	case StatusPendingDeleteDenied:
		return ExitPending
	default:
		return ExitError
	}
}

// Cleanup runs the post-merge branch cleanup protocol:
//
//  1. refuse protected branches;
//  2. preflight the remote ref with ls-remote; an absent ref is success;
//  3. require git merge-base --is-ancestor source integration;
//  4. delete with `git push <remote> --delete <source-ref>` (never force);
//  5. classify delete-denied / protected-ref / 403 as pending capability
//     denial and re-read ls-remote; verify an actual deletion with ls-remote
//     and fail if the ref is still advertised.
func Cleanup(ctx context.Context, opts Options) (Result, error) {
	opts.Remote = strings.TrimSpace(opts.Remote)
	if opts.Remote == "" {
		opts.Remote = DefaultRemote
	}
	if strings.HasPrefix(opts.Remote, "-") || strings.ContainsAny(opts.Remote, " \t\r\n") {
		return Result{}, fmt.Errorf("invalid remote %q", opts.Remote)
	}
	sourceRef, sourceBranch, err := normalizeSourceBranch(opts.SourceBranch)
	if err != nil {
		return Result{}, err
	}
	integrationRef := strings.TrimSpace(opts.IntegrationRef)
	if integrationRef == "" {
		integrationRef = DefaultIntegrationRef
	}
	integrationRef = normalizeIntegrationRef(integrationRef, opts.Remote)
	if integrationRef == sourceRef {
		// Deleting the integration branch is never cleanup.
		return Result{
			Status: StatusSkippedProtected, OK: false, Remote: opts.Remote,
			SourceBranch: sourceBranch, SourceRef: sourceRef,
			IntegrationRef: integrationRef, Protected: true,
			ReportMarker: "BRANCH-DELETE-PROTECTED " + sourceRef,
			ReportAction: "source ref is the integration target; never delete it",
		}, nil
	}

	res := Result{
		Remote: opts.Remote, SourceBranch: sourceBranch, SourceRef: sourceRef,
		IntegrationRef: integrationRef,
	}
	if protectedBranch(sourceBranch, sourceRef, opts.KeepPatterns) {
		res.Status = StatusSkippedProtected
		res.Protected = true
		res.ReportMarker = "BRANCH-DELETE-PROTECTED " + sourceRef
		res.ReportAction = "protected branch (main/master/beta/backup/live or -keep); do not delete"
		return res, nil
	}

	runner := opts.Runner
	if runner == nil {
		runner = GitRunner{}
	}

	// Preflight: is the source ref still advertised?
	pre := runner.Run(ctx, opts.Dir, "ls-remote", "--heads", opts.Remote, sourceRef)
	if pre.ExitCode != 0 {
		res.Status = StatusError
		res.ReportMarker = "BRANCH-DELETE-FAILED " + sourceRef + " code=ls-remote-failed"
		res.ReportAction = "fix git/credential access, then rerun cleanup; report blocked if it persists"
		res.DeleteOutput = sanitizeOutput(joinOutput(pre))
		return res, fmt.Errorf("git ls-remote preflight failed: %s", strings.TrimSpace(res.DeleteOutput))
	}
	preTip := parseLSRemoteTip(pre.Stdout, sourceRef)
	if preTip == "" {
		res.Status = StatusAlreadyAbsent
		res.OK = true
		res.VerifiedAbsent = true
		res.ReportMarker = "BRANCH-DELETE-VERIFIED " + sourceRef + " (already absent)"
		res.ReportAction = "record ls-remote evidence (empty) in the merge report"
		return res, nil
	}
	res.PreDeleteTip = preTip

	// Never delete history that has not been merged into the integration ref.
	// Check the remote tip from ls-remote rather than the local source ref: the
	// local branch may already be checked out elsewhere or deleted, while the
	// remote tip is exactly what the delete command would remove.
	mb := runner.Run(ctx, opts.Dir, "merge-base", "--is-ancestor", preTip, integrationRef)
	if mb.ExitCode != 0 {
		if mb.ExitCode == 1 {
			res.Status = StatusSkippedNotMerged
			res.ReportMarker = "BRANCH-DELETE-REFUSED " + sourceRef + " not-merged-into " + integrationRef
			res.ReportAction = "source branch is not an ancestor of the integration ref; merge first, do not delete"
			return res, nil
		}
		res.Status = StatusError
		res.ReportMarker = "BRANCH-DELETE-FAILED " + sourceRef + " code=ancestry-check-failed"
		res.ReportAction = "verify the source tip is available locally (fetch the source ref explicitly) and the integration ref exists; report blocked if unresolved"
		res.DeleteOutput = sanitizeOutput(joinOutput(mb))
		return res, fmt.Errorf("git merge-base --is-ancestor failed: %s", strings.TrimSpace(res.DeleteOutput))
	}
	res.Merged = true

	// Delete the remote ref. Explicit --delete, no --force and no :refspec.
	del := runner.Run(ctx, opts.Dir, "push", opts.Remote, "--delete", sourceRef)
	if del.ExitCode != 0 {
		status, denial := classifyDeleteFailure(del.Stdout, del.Stderr, del.Err)
		res.Status = status
		res.DenialCode = denial
		res.DeleteOutput = sanitizeOutput(joinOutput(del))
		// Record what is still on the remote as evidence for the report.
		post := runner.Run(ctx, opts.Dir, "ls-remote", "--heads", opts.Remote, sourceRef)
		if post.ExitCode == 0 {
			res.PostDeleteTip = parseLSRemoteTip(post.Stdout, sourceRef)
		}
		if status == StatusPendingDeleteDenied {
			res.ReportMarker = "BRANCH-DELETE-PENDING " + sourceRef + " code=" + denial
			res.ReportAction = "capability cannot delete refs: keep the branch, add 合入后删源分支 PENDING entry to the settlement report, notify lane_notify milestone (or blocked if deletion gates done), and hand off to control-plane cleanup; never force"
			return res, nil
		}
		res.ReportMarker = "BRANCH-DELETE-FAILED " + sourceRef + " code=" + denial
		res.ReportAction = "notify lane_notify blocked immediately; include delete output and ls-remote evidence in the report; do not mark done"
		return res, nil
	}

	// Verification is mandatory: a zero exit from push is not proof.
	post := runner.Run(ctx, opts.Dir, "ls-remote", "--heads", opts.Remote, sourceRef)
	if post.ExitCode != 0 {
		res.Status = StatusVerifyFailed
		res.ReportMarker = "BRANCH-DELETE-FAILED " + sourceRef + " code=verify-ls-remote-failed"
		res.ReportAction = "notify lane_notify blocked immediately; deletion cannot be verified; do not mark done"
		res.DeleteOutput = sanitizeOutput(joinOutput(post))
		return res, nil
	}
	postTip := parseLSRemoteTip(post.Stdout, sourceRef)
	if postTip != "" {
		res.Status = StatusVerifyFailed
		res.PostDeleteTip = postTip
		res.DenialCode = "still-present"
		res.ReportMarker = "BRANCH-DELETE-FAILED " + sourceRef + " code=verify-failed"
		res.ReportAction = "ls-remote still advertises the branch after delete; notify lane_notify blocked and do not mark done"
		return res, nil
	}
	res.Status = StatusDeleted
	res.OK = true
	res.Deleted = true
	res.VerifiedAbsent = true
	res.ReportMarker = "BRANCH-DELETE-VERIFIED " + sourceRef
	res.ReportAction = "record deletion and empty ls-remote verification in the merge report"
	return res, nil
}

func normalizeSourceBranch(raw string) (ref, branch string, err error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "", errors.New("source branch is required")
	}
	if strings.HasPrefix(raw, "refs/") {
		if !strings.HasPrefix(raw, "refs/heads/") {
			return "", "", fmt.Errorf("source must be a branch under refs/heads/: %q", raw)
		}
		branch = strings.TrimPrefix(raw, "refs/heads/")
	} else {
		branch = raw
	}
	if !validBranchName(branch) {
		return "", "", fmt.Errorf("invalid source branch name %q", branch)
	}
	return "refs/heads/" + branch, branch, nil
}

func normalizeIntegrationRef(raw, remote string) string {
	raw = strings.TrimSpace(raw)
	if strings.HasPrefix(raw, "refs/") {
		return raw
	}
	if remote != "" && strings.HasPrefix(raw, remote+"/") {
		return "refs/remotes/" + raw
	}
	return "refs/heads/" + raw
}

func validBranchName(b string) bool {
	if b == "" || b == "HEAD" || b == "@" || strings.HasPrefix(b, "-") {
		return false
	}
	if b != strings.TrimSpace(b) || strings.HasPrefix(b, "/") || strings.HasSuffix(b, "/") {
		return false
	}
	if strings.Contains(b, "//") || strings.Contains(b, "..") || strings.Contains(b, "@{") {
		return false
	}
	if strings.HasSuffix(b, ".") || strings.HasSuffix(b, ".lock") {
		return false
	}
	for _, r := range b {
		if r <= 0x20 || r == 0x7f {
			return false
		}
		switch r {
		case '~', '^', ':', '?', '*', '[', '\\':
			return false
		}
	}
	return true
}

func protectedBranch(branch, fullRef string, extra []string) bool {
	patterns := make([]string, 0, len(defaultKeepPatterns)+len(extra))
	patterns = append(patterns, defaultKeepPatterns...)
	patterns = append(patterns, extra...)
	for _, p := range patterns {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		target := branch
		if strings.HasPrefix(p, "refs/") {
			target = fullRef
		}
		if ok, err := path.Match(p, target); err == nil && ok {
			return true
		}
		if p == target {
			return true
		}
	}
	return false
}

func parseLSRemoteTip(stdout, ref string) string {
	for _, line := range strings.Split(stdout, "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[1] == ref {
			return fields[0]
		}
	}
	return ""
}

func classifyDeleteFailure(stdout, stderr, startErr string) (status, denial string) {
	s := strings.ToLower(strings.Join([]string{stdout, stderr, startErr}, "\n"))
	switch {
	case strings.Contains(s, "delete-denied"):
		return StatusPendingDeleteDenied, "delete-denied"
	case strings.Contains(s, "protected-ref") || strings.Contains(s, "protected ref"):
		return StatusPendingDeleteDenied, "protected-ref"
	case strings.Contains(s, "deletion prohibited"),
		strings.Contains(s, "does not support deleting refs"),
		strings.Contains(s, "denydeletes"):
		return StatusPendingDeleteDenied, "delete-disabled"
	case strings.Contains(s, "403"),
		strings.Contains(s, "permission denied"),
		strings.Contains(s, "not authorized"),
		strings.Contains(s, "authentication failed"),
		strings.Contains(s, "invalid username or token"):
		return StatusPendingDeleteDenied, "delete-denied"
	default:
		return StatusDeleteFailed, "delete-failed"
	}
}

func joinOutput(r CmdResult) string {
	parts := make([]string, 0, 3)
	if s := strings.TrimSpace(r.Stdout); s != "" {
		parts = append(parts, s)
	}
	if s := strings.TrimSpace(r.Stderr); s != "" {
		parts = append(parts, s)
	}
	if s := strings.TrimSpace(r.Err); s != "" {
		parts = append(parts, s)
	}
	return strings.Join(parts, "\n")
}

var (
	urlUserInfoRe = regexp.MustCompile(`(https?://)[^/@\s]+@`)
	tokenRe       = regexp.MustCompile(`\b(?:cbt|cbk|cba|ghp|gho|ghs|github_pat)_[A-Za-z0-9_]+`)
)

func sanitizeOutput(s string) string {
	s = urlUserInfoRe.ReplaceAllString(s, "${1}<redacted>@")
	s = tokenRe.ReplaceAllString(s, "<redacted-token>")
	if len(s) > 4000 {
		s = s[:4000] + "...(truncated)"
	}
	return s
}
