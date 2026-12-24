package credbroker

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/trunk"
)

// landPushTimeout bounds one real land (ls-remote + fetch + push + readback).
const landPushTimeout = 2 * time.Minute

// landPushFunc is the real push capability handed to trunk.DecideLand. It is
// only reached with both operator switches on (DecideLand denies closed
// before calling it otherwise), and it trusts nothing the caller asserted:
// live main, the candidate tree, and fast-forward ancestry are all re-proven
// from upstream objects with the broker's own credential, mirroring
// delete-merged/promote. Every failure is a refusal; main is touched exactly
// once, by a lease-guarded push of the verified candidate, and success is
// only reported after an ls-remote readback equals the candidate head.
//
// Candidate objects must be fetchable from upstream (reachable from some
// ref, e.g. a gate-published candidate branch). A purely local synthetic
// squash commit is refused closed ("candidate objects not fetchable") rather
// than landed on the caller's word.
func (l *LandAdmin) landPushFunc(req trunk.LandRequest) trunk.PushFunc {
	testedTree := strings.TrimSpace(req.TestedTreeHash)
	return func(ctx context.Context, repo, ref, oldSHA, newSHA string) error {
		if ref != "refs/heads/main" {
			return fmt.Errorf("land push only allows refs/heads/main, got %q", ref)
		}
		entryName, ok := l.whitelist[repo]
		if !ok {
			return fmt.Errorf("land push repo %q is not whitelisted", repo)
		}
		if !isHexOID(oldSHA) || !isHexOID(newSHA) || strings.EqualFold(oldSHA, newSHA) {
			return fmt.Errorf("invalid land push coordinates old=%q new=%q", oldSHA, newSHA)
		}
		if l.audit == nil {
			return fmt.Errorf("audit unavailable; refusing real land push")
		}
		if l.git == nil || l.git.gitBin == "" {
			return fmt.Errorf("git binary unavailable; refusing real land push")
		}
		entry, ok := l.entries[entryName]
		if !ok || (entry.Kind != "" && entry.Kind != KindGit) {
			return fmt.Errorf("configured git entry %q for the whitelisted repository is unavailable", entryName)
		}
		canonicalRepo, repoRef, err := normalizeDeleteMergedRepo(repo)
		if err != nil || canonicalRepo != repo {
			return fmt.Errorf("land push repo %q is not an exact owner/repo binding", repo)
		}
		upstream, env, dny := deleteMergedGitEnv(entry, repoRef)
		if dny != nil {
			return fmt.Errorf("upstream credential unavailable")
		}
		ctx, cancel := context.WithTimeout(ctx, landPushTimeout)
		defer cancel()
		mirror, err := os.MkdirTemp("", "cred-broker-land-*")
		if err != nil {
			return fmt.Errorf("cannot create the verification mirror")
		}
		defer os.RemoveAll(mirror)
		if _, err := l.git.runGitTimeout(ctx, ancestryLocalTimeout, mirror, nil, nil, "init", "--bare", "-q"); err != nil {
			return fmt.Errorf("cannot initialize the verification mirror")
		}
		// CAS: live main must still be the head the candidate was built on.
		// The caller's live_main_head is never trusted for this.
		liveMain, err := l.git.remoteTip(ctx, mirror, env, upstream, ref)
		if err != nil {
			return fmt.Errorf("cannot read live main; refusing (UNKNOWN)")
		}
		if !strings.EqualFold(liveMain, oldSHA) {
			return fmt.Errorf("main advanced past candidate parent (live=%s parent=%s); refusing", liveMain, oldSHA)
		}
		// Fetch main + candidate objects (full: the push needs them).
		if _, err := l.git.runGitTimeout(ctx, landPushTimeout, mirror, env, nil,
			"fetch", "-q", "--no-tags", upstream,
			"+"+ref+":refs/land/main", newSHA); err != nil {
			return fmt.Errorf("candidate objects not fetchable upstream; refusing to land on caller assertion")
		}
		if !l.git.objectPresent(ctx, mirror, newSHA) {
			return fmt.Errorf("candidate head absent after fetch; refusing (UNKNOWN)")
		}
		// The fetched candidate's real tree must equal the GREEN tested tree.
		treeOut, err := l.git.runGitTimeout(ctx, ancestryLocalTimeout, mirror, nil, nil,
			"rev-parse", "--verify", newSHA+"^{tree}")
		if err != nil {
			return fmt.Errorf("cannot read candidate tree; refusing (UNKNOWN)")
		}
		if got := strings.TrimSpace(string(treeOut)); !strings.EqualFold(got, testedTree) {
			return fmt.Errorf("candidate tree %s != tested tree %s; refusing untested tree", got, testedTree)
		}
		// Fast-forward only: live main must be an ancestor of the candidate.
		if _, err := l.git.runGitTimeout(ctx, ancestryLocalTimeout, mirror, nil, nil,
			"merge-base", "--is-ancestor", oldSHA, newSHA); err != nil {
			return fmt.Errorf("candidate is not a fast-forward of live main; refusing")
		}
		// Audit allow-row before mutation, fail closed (delete-merged rule).
		if err := l.audit.Write(Event{
			TS: l.now().UTC().Format(time.RFC3339Nano), Actor: "admin",
			Event: "use.land", Entry: entryName, Op: OpLand, Scope: req.TrainID,
			Repo: repo, Ref: ref, Decision: "allow", Result: "pushing",
			Detail: fmt.Sprintf("via=admin-socket mode=real action=pushing train_id=%s repo=%s head=%s main=%s tree=%s",
				nonEmpty(req.TrainID, "none"), repo, newSHA, oldSHA, testedTree),
		}); err != nil {
			return fmt.Errorf("audit unavailable; refusing real land push")
		}
		// One lease-guarded push: the lease re-checks main==oldSHA at the
		// upstream, closing the ls-remote→push race; ancestry proof above
		// makes the update a fast-forward, never a rewrite.
		if _, err := l.git.runGitTimeout(ctx, landPushTimeout, mirror, env, nil,
			"push", "--porcelain", "--no-follow-tags", "--atomic",
			"--force-with-lease="+ref+":"+oldSHA, upstream, newSHA+":"+ref); err != nil {
			return fmt.Errorf("upstream refused the land push")
		}
		after, err := l.git.remoteTip(ctx, mirror, env, upstream, ref)
		if err != nil {
			return fmt.Errorf("land push readback failed; main state UNKNOWN, verify before retry")
		}
		if !strings.EqualFold(after, newSHA) {
			return fmt.Errorf("land push readback %s != candidate %s", after, newSHA)
		}
		_ = l.audit.Write(Event{
			TS: l.now().UTC().Format(time.RFC3339Nano), Actor: "admin",
			Event: "use.land-verified", Entry: entryName, Op: OpLand, Scope: req.TrainID,
			Repo: repo, Ref: ref, Decision: "allow", Result: "pushed-verified",
			Detail: fmt.Sprintf("via=admin-socket mode=real action=pushed train_id=%s repo=%s head=%s main=%s",
				nonEmpty(req.TrainID, "none"), repo, newSHA, oldSHA),
		})
		return nil
	}
}
