package main

// Candidate precheck: reject a candidate before any artifact/checkout/
// capability work when we already know it cannot carry this dispatch.
//
// The 8502 incident burned the whole transient retry budget on a candidate
// whose checkout was absent and whose parent-lease token file was absent. Both
// are permanent properties of that candidate for this repo/workdir, so they
// must not open the short spawn breaker, must not call endAttempt, and must not
// wait on the backoff clock. When every candidate is rejected this way, the
// dispatch ends with a named spawn_candidate_unavailable error instead of the
// generic dispatch_queue_exhausted/NOEXT shape.

import (
	"context"
	"fmt"
	"os"
	"sort"
	"strings"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/preflight"
)

type spawnCandidateIssueClass string

const (
	spawnCandidateClassPermanent spawnCandidateIssueClass = "permanent"
	spawnCandidateClassTransient spawnCandidateIssueClass = "transient"
)

type spawnCandidateIssueKind string

const (
	spawnIssueCheckoutMissing    spawnCandidateIssueKind = "spawn_checkout_missing"
	spawnIssueCheckoutProbe      spawnCandidateIssueKind = "spawn_checkout_probe_unknown"
	spawnIssueLeaseTokenMissing  spawnCandidateIssueKind = "spawn_lease_token_missing"
	spawnIssueLeaseTokenInvalid  spawnCandidateIssueKind = "spawn_lease_token_invalid"
	spawnIssueLeaseTokenUnmapped spawnCandidateIssueKind = "spawn_lease_token_unmapped"
	spawnIssueRepoBindingFailed  spawnCandidateIssueKind = "spawn_repo_binding_failed"
	spawnIssueCredentialConfig   spawnCandidateIssueKind = "spawn_credential_config_invalid"
)

// classifySpawnCandidateIssue is the single transient/permanent decision for
// candidate precheck findings. Only an inconclusive probe is transient; a
// transient finding is logged for visibility but never removes a candidate.
// Every confirmed finding is permanent and removes the candidate without
// touching the retry budget.
func classifySpawnCandidateIssue(kind spawnCandidateIssueKind) spawnCandidateIssueClass {
	switch kind {
	case spawnIssueCheckoutProbe:
		return spawnCandidateClassTransient
	default:
		return spawnCandidateClassPermanent
	}
}

type spawnCandidateIssue struct {
	Kind     spawnCandidateIssueKind
	Class    spawnCandidateIssueClass
	Repo     string
	Checkout string
	Token    string
	Detail   string
}

type spawnCandidateDefect struct {
	Backend string
	Repo    string
	Issues  []spawnCandidateIssue
}

func (d *spawnCandidateDefect) add(kind spawnCandidateIssueKind, repo, checkout, token, detail string) {
	if d == nil {
		return
	}
	if repo != "" {
		d.Repo = repo
	}
	d.Issues = append(d.Issues, spawnCandidateIssue{
		Kind:     kind,
		Class:    classifySpawnCandidateIssue(kind),
		Repo:     repo,
		Checkout: checkout,
		Token:    token,
		Detail:   strings.TrimSpace(detail),
	})
}

func (d *spawnCandidateDefect) permanent() bool {
	if d == nil {
		return false
	}
	for _, issue := range d.Issues {
		if issue.Class == spawnCandidateClassPermanent {
			return true
		}
	}
	return false
}

// precheckSpawnCandidate performs only local/read-only checks: the parent
// lease token file for the resolved repo, and the existence of the checkout on
// this candidate. It returns nil when the candidate may continue.
func (r *acpRunner) precheckSpawnCandidate(ctx context.Context, c *client.Client, target preflight.Target) *spawnCandidateDefect {
	if r == nil {
		return nil
	}
	defect := &spawnCandidateDefect{Backend: target.Backend.Name}
	tokenBlocked := false
	if d := r.credDispatch; d != nil {
		if d.err != nil {
			defect.add(spawnIssueCredentialConfig, "", "", "", d.err.Error())
			tokenBlocked = true
		} else if d.cfg.credDispatchLeaseMode() {
			repo, source, tokenPath, err := r.precheckDispatchLeaseToken(ctx, d)
			if err != nil {
				kind := spawnIssueLeaseTokenInvalid
				if tokenPath == "" {
					kind = spawnIssueLeaseTokenUnmapped
				} else if os.IsNotExist(err) {
					kind = spawnIssueLeaseTokenMissing
				}
				defect.add(kind, repo, "", tokenPath, err.Error())
				tokenBlocked = true
			} else {
				_ = source
				defect.Repo = repo
			}
		}
	}

	if c != nil && r.cfg != nil {
		if src, ok := r.checkoutGateTargets(r.cfg.remoteCwd); ok {
			probe := r.probeCheckoutFacts(ctx, c, src.Remote)
			switch {
			case probe.ProbeIndeterminate:
				// Never reject on an inconclusive probe: the real checkout
				// gate below keeps its UNKNOWN allow-through behavior.
				issue := spawnCandidateIssue{
					Kind:     spawnIssueCheckoutProbe,
					Class:    classifySpawnCandidateIssue(spawnIssueCheckoutProbe),
					Repo:     defect.Repo,
					Checkout: src.Remote,
					Detail:   probe.Detail,
				}
				defect.Issues = append(defect.Issues, issue)
			case !probe.Exists:
				repairable := r.checkoutRepairPossible(src) ||
					r.workspaceSyncSourceSkipReason(src) == ""
				if tokenBlocked || !repairable {
					defect.add(spawnIssueCheckoutMissing, defect.Repo, src.Remote, "", probe.NotReadyReason())
				}
			}
		}
	}
	if defect.permanent() {
		return defect
	}
	// Transient-only findings are still made visible, but the candidate stays.
	if len(defect.Issues) > 0 {
		r.logSpawnCandidatePrecheck(defect, false)
	}
	return nil
}

// precheckDispatchLeaseToken resolves the exact repo binding and returns the
// parent lease token path after existence/mode validation. It does not read or
// log the token contents.
func (r *acpRunner) precheckDispatchLeaseToken(ctx context.Context, d *credDispatchIssuer) (repo, source, tokenPath string, err error) {
	repo, source, err = r.resolveDispatchRepo(ctx, d)
	if err != nil {
		return repo, source, "", err
	}
	if repo == "" {
		return "", source, "", fmt.Errorf("empty repository binding")
	}
	tokenPath, err = d.cfg.leaseTokenFileForRepo(repo, source)
	if err != nil {
		return repo, source, "", err
	}
	fi, err := os.Lstat(tokenPath)
	if err != nil {
		return repo, source, tokenPath, err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return repo, source, tokenPath, fmt.Errorf("lease token must not be a symlink")
	}
	if !fi.Mode().IsRegular() {
		return repo, source, tokenPath, fmt.Errorf("lease token is not a regular file")
	}
	if perm := fi.Mode().Perm(); perm&0o077 != 0 {
		return repo, source, tokenPath, fmt.Errorf("lease token mode %04o is not 0600", perm)
	}
	return repo, source, tokenPath, nil
}

// checkoutRepairPossible reports whether the checkout gate could repair a
// missing directory by partial clone. It only checks the local decision
// inputs; the clone itself stays in the gate.
func (r *acpRunner) checkoutRepairPossible(src workspaceSyncSource) bool {
	repo, ok := r.checkoutRepoForPath(src.Remote)
	if !ok {
		return false
	}
	_, _, err := checkoutCloneURLsForRepo(repo)
	return err == nil
}

func (r *acpRunner) logSpawnCandidatePrecheck(d *spawnCandidateDefect, rejected bool) {
	if d == nil {
		return
	}
	outcome := "precheck"
	if rejected {
		outcome = "skip"
	}
	for _, issue := range d.Issues {
		r.decisionf("spawn", outcome, string(issue.Kind),
			"backend=%s repo=%s checkout=%s leasefile=%s class=%s detail=%s",
			d.Backend, firstNonEmpty(issue.Repo, d.Repo), issue.Checkout, issue.Token, issue.Class, issue.Detail)
		r.logf("SPAWN-CANDIDATE-PRECHECK trace=%s backend=%s kind=%s repo=%s checkout=%s leasefile=%s class=%s detail=%s",
			r.spawnTrace(), d.Backend, issue.Kind, firstNonEmpty(issue.Repo, d.Repo), issue.Checkout, issue.Token, issue.Class, issue.Detail)
	}
}

// spawnCandidateUnavailable is the explicit terminal for "every candidate was
// rejected by precheck". It names repo/token/checkout/candidate instead of
// falling through to dispatch_queue_exhausted.
func (r *acpRunner) spawnCandidateUnavailable(defects []*spawnCandidateDefect) stepResult {
	detail := summarizeSpawnCandidateDefects(defects)
	msg := fmt.Sprintf("spawn_candidate_unavailable: no usable spawn candidate (trace=%s): %s", r.cfg.trace, detail)
	r.decisionf("spawn", "fatal", "spawn_candidate_unavailable", "%s", detail)
	r.logf("SPAWN-CANDIDATE-UNAVAILABLE trace=%s %s", r.cfg.trace, detail)
	r.surfaceFatal("spawn_candidate_unavailable", "", msg)
	r.endTaskWithCode(1, msg, "spawn_candidate_unavailable")
	return stepResult{action: stepFatal, code: 1, fatal: msg}
}

// summarizeSpawnCandidateDefects groups by concrete missing resource so a
// multi-candidate failure stays readable and deterministic.
func summarizeSpawnCandidateDefects(defects []*spawnCandidateDefect) string {
	repo := ""
	checkouts := map[string][]string{}
	tokens := map[string][]string{}
	other := map[string][]string{}
	for _, d := range defects {
		if repo == "" && d.Repo != "" {
			repo = d.Repo
		}
		for _, issue := range d.Issues {
			switch issue.Kind {
			case spawnIssueCheckoutMissing:
				checkouts[issue.Checkout] = append(checkouts[issue.Checkout], d.Backend)
			case spawnIssueLeaseTokenMissing, spawnIssueLeaseTokenInvalid, spawnIssueLeaseTokenUnmapped:
				key := issue.Token
				if key == "" {
					key = "repo=" + firstNonEmpty(issue.Repo, d.Repo)
				}
				tokens[key] = append(tokens[key], d.Backend)
			default:
				other[string(issue.Kind)+" "+issue.Detail] = append(other[string(issue.Kind)+" "+issue.Detail], d.Backend)
			}
		}
	}
	var parts []string
	if repo != "" {
		parts = append(parts, "repo="+repo)
	}
	for _, group := range []struct {
		label string
		items map[string][]string
	}{
		{"checkout", checkouts},
		{"leasefile", tokens},
		{"issue", other},
	} {
		keys := make([]string, 0, len(group.items))
		for k := range group.items {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			parts = append(parts, fmt.Sprintf("%s=%s candidates=%s", group.label, k, strings.Join(uniqueSorted(group.items[k]), ",")))
		}
	}
	if len(parts) == 0 {
		parts = append(parts, "candidates=unknown")
	}
	return strings.Join(parts, "; ")
}

func uniqueSorted(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}
