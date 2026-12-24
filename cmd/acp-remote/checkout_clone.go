package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/credbroker"
	"github.com/stickland1101/bridge/internal/credtools"
)

// checkoutCloneTimeout bounds one lease-side checkout repair. The enclosing
// spawn step uses spawnCheckoutStepTimeout as well; this is the inner bound.
const checkoutCloneTimeout = 120 * time.Second

// checkoutCloneScript repairs a missing/broken checkout on the lease itself.
//
// It is deliberately idempotent and non-destructive:
//   - an existing .git is never re-cloned or reset; only the origin fetch URL
//     and push URL are normalized, and a fetch/checkout happens only when HEAD
//     is invalid;
//   - a missing directory is cloned with a partial clone (tree:0), shallow and
//     single-branch, so a new lease does not pull full history;
//   - a non-empty non-git directory is refused (never overwritten).
//
// Dual-URL contract: origin is the GitHub fetch URL (direct; global insteadOf
// may still rewrite it to the broker as a documented detour), while
// remote.origin.pushurl is the broker entry so push keeps ref_allow scope.
const checkoutCloneScript = `dir=$1
origin=$2
push=$3
if [ -z "$dir" ] || [ -z "$origin" ] || [ -z "$push" ]; then
  echo "clone_error=missing_arg"
  exit 2
fi
if [ -e "$dir/.git" ]; then
  if git -C "$dir" remote get-url origin >/dev/null 2>&1; then
    git -C "$dir" remote set-url origin "$origin" || { echo "clone_error=set_origin"; exit 5; }
  else
    git -C "$dir" remote add origin "$origin" || { echo "clone_error=add_origin"; exit 5; }
  fi
  git -C "$dir" config remote.origin.pushurl "$push" || { echo "clone_error=set_pushurl"; exit 5; }
  if ! git -C "$dir" rev-parse --verify HEAD >/dev/null 2>&1; then
    GIT_TERMINAL_PROMPT=0 git -C "$dir" fetch --filter=tree:0 --depth 1 origin HEAD || { echo "clone_error=fetch_head"; exit 6; }
    git -C "$dir" checkout --detach FETCH_HEAD || { echo "clone_error=checkout_head"; exit 7; }
  fi
  echo "already=1"
  git -C "$dir" rev-parse --verify HEAD 2>/dev/null || true
  exit 0
fi
parent=$(dirname "$dir")
mkdir -p "$parent" || { echo "clone_error=mkdir_parent"; exit 4; }
if [ -d "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
  echo "clone_error=dir_nonempty"
  exit 3
fi
tmp="$dir.wsync-clone.$$"
errf="$tmp.err"
rm -rf "$tmp" "$errf"
GIT_TERMINAL_PROMPT=0 git clone --filter=tree:0 --depth 1 --single-branch --no-tags "$origin" "$tmp" 2>"$errf"
rc=$?
if [ "$rc" -ne 0 ]; then
  echo "clone_rc=$rc"
  sed -n '1,20{s/^/clone_err=/;p;}' "$errf" 2>/dev/null
  rm -rf "$tmp" "$errf"
  exit "$rc"
fi
rm -f "$errf"
git -C "$tmp" remote set-url origin "$origin" || { rm -rf "$tmp"; echo "clone_error=set_origin"; exit 5; }
git -C "$tmp" config remote.origin.pushurl "$push" || { rm -rf "$tmp"; echo "clone_error=set_pushurl"; exit 5; }
if [ -d "$dir" ]; then
  rmdir "$dir" 2>/dev/null || { rm -rf "$tmp"; echo "clone_error=dir_race"; exit 8; }
fi
mv "$tmp" "$dir" || { rm -rf "$tmp"; echo "clone_error=move"; exit 9; }
echo "clone_ok=1"
git -C "$dir" rev-parse --verify HEAD 2>/dev/null || true
git -C "$dir" config --get remote.origin.url 2>/dev/null || true
git -C "$dir" config --get remote.origin.pushurl 2>/dev/null || true
exit 0
`

// checkoutRepoForPath resolves the exact repository for a lease workspace.
// The folder map is the operator-owned source (it covers /work/<repo> even
// when the checkout is missing); the dispatch declaration is only a fallback
// when its repo basename matches the target directory exactly.
func (r *acpRunner) checkoutRepoForPath(path string) (string, bool) {
	if r == nil || r.credDispatch == nil {
		return "", false
	}
	if repo, ok := folderRepoForPath(r.credDispatch.cfg.FolderRepos, path); ok {
		return repo, true
	}
	declared := strings.TrimSpace(r.credDispatch.cfg.Spec.Repo)
	if declared == "" {
		return "", false
	}
	repo, err := credbroker.NormalizeRepoBinding(declared)
	if err != nil {
		return "", false
	}
	base := filepath.Base(filepath.Clean(strings.TrimSpace(path)))
	if base == "" || base == "." || base == "/" {
		return "", false
	}
	if strings.TrimSuffix(repo, ".git") != "" &&
		filepath.Base(strings.TrimSuffix(repo, ".git")) == base {
		return repo, true
	}
	return "", false
}

// checkoutCloneURLsForRepo builds the required dual-URL pair: GitHub for
// fetch (never hardcode the broker as the fetch origin) and the broker git
// entry for push (keeps the capability ref_allow scope).
func checkoutCloneURLsForRepo(repo string) (origin, push string, err error) {
	repo, err = credbroker.NormalizeRepoBinding(strings.TrimSpace(repo))
	if err != nil {
		return "", "", err
	}
	origin = "https://github.com/" + repo
	base := strings.TrimRight(credtools.EffectiveBrokerURL(os.Getenv(credtools.EnvCredURL)), "/")
	push = base + credtools.BrokerGitEntryPath + repo
	return origin, push, nil
}

// repairCheckoutByClone repairs the lease checkout over the lease's own git
// connection. It returns true when the repair script completed (the caller
// re-probes), false when it was not applicable or failed (the caller keeps the
// existing skip/quarantine behavior).
func (r *acpRunner) repairCheckoutByClone(ctx context.Context, c workspaceSyncClient, src workspaceSyncSource) bool {
	repo, ok := r.checkoutRepoForPath(src.Remote)
	if !ok {
		r.logf("DISPATCH-CHECKOUT-CLONE-SKIP trace=%s path=%s reason=repo-unresolved",
			r.cfg.trace, src.Remote)
		r.decisionf("checkout", "clone_skip", "-", "path=%s reason=repo-unresolved", src.Remote)
		return false
	}
	origin, push, err := checkoutCloneURLsForRepo(repo)
	if err != nil {
		r.logf("DISPATCH-CHECKOUT-CLONE-SKIP trace=%s path=%s repo=%s reason=bad_repo err=%v",
			r.cfg.trace, src.Remote, repo, err)
		r.decisionf("checkout", "clone_skip", "-", "path=%s repo=%s reason=bad_repo err=%v", src.Remote, repo, err)
		return false
	}
	var out bytes.Buffer
	pctx, cancel := context.WithTimeout(ctx, checkoutCloneTimeout)
	defer cancel()
	code, execErr := c.Exec(pctx, client.ExecReq{
		Argv:     []string{"/bin/sh", "-c", checkoutCloneScript, "sh", src.Remote, origin, push},
		Cwd:      "/tmp",
		TimeoutS: int(checkoutCloneTimeout / time.Second),
		Env:      map[string]string{"GIT_TERMINAL_PROMPT": "0"},
	}, func(ev client.Event) {
		if ev.T == "out" {
			out.Write(ev.Bytes())
		}
	})
	detail := strings.TrimSpace(out.String())
	if len(detail) > 600 {
		detail = detail[:600] + "…"
	}
	if execErr != nil || code != 0 {
		r.logf("DISPATCH-CHECKOUT-CLONE-FAIL trace=%s path=%s repo=%s rc=%d err=%v out=%s",
			r.cfg.trace, src.Remote, repo, code, execErr, detail)
		r.decisionf("checkout", "clone_fail", "checkout_clone_failed",
			"path=%s repo=%s rc=%d err=%v", src.Remote, repo, code, execErr)
		return false
	}
	r.logf("DISPATCH-CHECKOUT-CLONE-OK trace=%s path=%s repo=%s out=%s",
		r.cfg.trace, src.Remote, repo, detail)
	r.decisionf("checkout", "clone_ok", "-", "path=%s repo=%s", src.Remote, repo)
	return true
}
