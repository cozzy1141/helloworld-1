package main

import (
	"bytes"
	"context"
	"fmt"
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
//   - a non-empty non-git directory is refused (never overwritten);
//   - a symlinked target directory is refused, never followed/overwritten.
//
// Dual-URL contract: origin is the GitHub fetch URL, while
// remote.origin.pushurl is the broker entry so push keeps ref_allow scope.
// The fetch rewrite (broker mode) and credential helper are self-injected via
// the Exec environment (checkoutCloneEnv), not read from lease-global
// gitconfig: an empty lease (no global insteadOf/helper) still lands, and a
// stale global cannot silently reroute the clone.
//
// Before any network operation the script echoes one injection_state= line
// (helper/token/askpass/legacy_helper presence). It never terminally fails
// for missing injection: checkout runs before credential issuance, so an
// empty BRIDGE_CRED_TOKEN is the common case, and a public repo or an
// existing channel must still land. Go-side classification of a failure
// (classifyCheckoutCloneFailure) decides whether missing injection was the
// cause.
const checkoutCloneScript = `dir=$1
origin=$2
push=$3
tier=$4
if [ -z "$dir" ] || [ -z "$origin" ] || [ -z "$push" ]; then
  echo "clone_error=missing_arg"
  exit 2
fi
if [ -L "$dir" ]; then
  echo "clone_error=dir_symlink"
  exit 3
fi
cred_injection_state() {
  askpass=empty
  if [ -n "${GIT_ASKPASS:-}" ] || [ -n "${SSH_ASKPASS:-}" ]; then askpass=present; fi
  legacy_helper=absent
  while IFS= read -r h; do
    case "$h" in
      ""|*cred-git-helper*|*"cred git-helper"*) ;;
      *) legacy_helper=present ;;
    esac
  done <<EOF
$(git config --global --get-all credential.helper 2>/dev/null)
$(git config --global --get-all credential.https://github.com.helper 2>/dev/null)
EOF
  helper=missing
  if command -v cred-git-helper >/dev/null 2>&1; then
    helper=present
  elif command -v bridge >/dev/null 2>&1 && printf '' | bridge cred-git-helper get >/dev/null 2>&1; then
    helper=bridge
    # Repoint the env-injected helper at the bridge fallback. The reset
    # entry comes first: credential.helper is append-semantics.
    n=${GIT_CONFIG_COUNT:-0}
    eval "GIT_CONFIG_KEY_$n=credential.helper GIT_CONFIG_VALUE_$n='' export GIT_CONFIG_KEY_$n GIT_CONFIG_VALUE_$n"
    n=$((n+1))
    eval "GIT_CONFIG_KEY_$n=credential.helper GIT_CONFIG_VALUE_$n='!bridge cred-git-helper' export GIT_CONFIG_KEY_$n GIT_CONFIG_VALUE_$n"
    n=$((n+1))
    if git config --get-all credential.https://github.com.helper 2>/dev/null | grep -q 'cred-git-helper'; then
      eval "GIT_CONFIG_KEY_$n=credential.https://github.com.helper GIT_CONFIG_VALUE_$n='' export GIT_CONFIG_KEY_$n GIT_CONFIG_VALUE_$n"
      n=$((n+1))
      eval "GIT_CONFIG_KEY_$n=credential.https://github.com.helper GIT_CONFIG_VALUE_$n='!bridge cred-git-helper --direct' export GIT_CONFIG_KEY_$n GIT_CONFIG_VALUE_$n"
      n=$((n+1))
    fi
    GIT_CONFIG_COUNT=$n
    export GIT_CONFIG_COUNT
  fi
  token=empty
  if [ -n "${BRIDGE_CRED_TOKEN:-}" ]; then token=present; fi
  echo "injection_state=helper=$helper token=$token askpass=$askpass legacy_helper=$legacy_helper"
}
if [ -e "$dir/.git" ]; then
  if git -C "$dir" remote get-url origin >/dev/null 2>&1; then
    git -C "$dir" remote set-url origin "$origin" || { echo "clone_error=set_origin"; exit 5; }
  else
    git -C "$dir" remote add origin "$origin" || { echo "clone_error=add_origin"; exit 5; }
  fi
  git -C "$dir" config remote.origin.pushurl "$push" || { echo "clone_error=set_pushurl"; exit 5; }
  if ! git -C "$dir" rev-parse --verify HEAD >/dev/null 2>&1; then
    cred_injection_state
    errf=$(mktemp "${TMPDIR:-/tmp}/bridge-checkout-fetch-err.XXXXXX") || errf=/dev/null
    if [ "$tier" = "full" ]; then
      GIT_TERMINAL_PROMPT=0 git -C "$dir" fetch origin HEAD 2>"$errf"
    else
      GIT_TERMINAL_PROMPT=0 git -C "$dir" fetch --filter=tree:0 --depth 1 origin HEAD 2>"$errf"
    fi
    rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "clone_error=fetch_head"
      echo "clone_rc=$rc"
      sed -n '1,20{s/^/clone_err=/;p;}' "$errf" 2>/dev/null
      rm -f "$errf"
      exit 6
    fi
    rm -f "$errf"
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
cred_injection_state
tmp="$dir.wsync-clone.$$"
errf="$tmp.err"
rm -rf "$tmp" "$errf"
if [ "$tier" = "full" ]; then
  GIT_TERMINAL_PROMPT=0 git clone --no-tags "$origin" "$tmp" 2>"$errf"
else
  GIT_TERMINAL_PROMPT=0 git clone --filter=tree:0 --depth 1 --single-branch --no-tags "$origin" "$tmp" 2>"$errf"
fi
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

// checkoutCloneEnvFn builds the Exec environment for one checkout repair.
// It is a variable only so tests can translate the broker prefix to a local
// file:// upstream; production always uses checkoutCloneEnv.
var checkoutCloneEnvFn = checkoutCloneEnv

// checkoutCloneEnv self-injects the credential routing a checkout clone
// needs, instead of depending on lease-global gitconfig injection (which an
// empty lease simply does not have, and a stale lease may have wrong):
//
//   - broker mode (default): a repo-exact insteadOf rewrites the GitHub
//     origin to the broker git entry. Exact (longer) prefix is required: a
//     generic https://github.com/ entry does not reliably override a stale
//     lease-global rewrite. Fetch traffic goes through the broker, as the
//     legacy global form did.
//   - direct mode (BRIDGE_CRED_DIRECT_FETCH=on): no insteadOf at all (fetch
//     stays direct, no broker traffic); a host-scoped
//     credential.https://github.com.helper=!cred-git-helper --direct plus
//     useHttpPath mints a short-lived installation token, mirroring
//     credtools.InstallDirectFetchRewrite. BRIDGE_CRED_DIRECT is the old
//     mint path and deliberately does not select this mode.
//
// credential.helper is append-semantics, so every helper injection starts
// with an empty-value reset entry; otherwise a staged global store helper
// answers first. The generic helper is always injected (broker pushurl
// form). The capability token itself is never placed in argv, script, or
// Env: the helper reads BRIDGE_CRED_TOKEN from the lease-side environment
// when git asks. BRIDGE_CRED_URL is injected so the helper can pin the
// token to the broker host even when the lease env lacks it.
//
// The returned mode ("broker"|"direct") is evidence for decision/log rows.
func checkoutCloneEnv(repo string) (map[string]string, string) {
	brokerURL := credtools.EffectiveBrokerURL(os.Getenv(credtools.EnvCredURL))
	direct := credtools.DirectFetchEnabled(os.Getenv)
	prefix, _ := credtools.BrokerRemotePrefix(brokerURL)
	return checkoutCloneEnvFor(repo, prefix, brokerURL, direct)
}

// checkoutCloneEnvFor is checkoutCloneEnv with explicit prefix/broker/mode;
// tests pass a file:// prefix over local bare repos as the broker-prefix
// equivalent. An empty prefix in broker mode (invalid broker URL) skips the
// insteadOf entries; the failure then surfaces through classification
// instead of a silently wrong rewrite.
func checkoutCloneEnvFor(repo, prefix, brokerURL string, direct bool) (map[string]string, string) {
	var pairs [][2]string
	mode := "broker"
	if direct {
		mode = "direct"
		pairs = append(pairs,
			[2]string{"credential.https://github.com.helper", ""},
			[2]string{"credential.https://github.com.helper", "!" + credtools.HelperName + " --direct"},
			[2]string{"credential.https://github.com.useHttpPath", "true"},
		)
	} else if prefix != "" && repo != "" {
		key := "url." + prefix + repo + ".insteadOf"
		pairs = append(pairs,
			[2]string{key, "https://github.com/" + repo},
			[2]string{key, "git@github.com:" + repo},
		)
	}
	pairs = append(pairs,
		[2]string{"credential.helper", ""},
		[2]string{"credential.helper", "!" + credtools.HelperName},
	)
	env := map[string]string{
		"GIT_TERMINAL_PROMPT": "0",
		credtools.EnvCredURL:  brokerURL,
		"GIT_CONFIG_COUNT":    fmt.Sprintf("%d", len(pairs)),
	}
	for i, p := range pairs {
		env[fmt.Sprintf("GIT_CONFIG_KEY_%d", i)] = p[0]
		env[fmt.Sprintf("GIT_CONFIG_VALUE_%d", i)] = p[1]
	}
	return env, mode
}

// classifyCheckoutCloneFailure types a failed repair from the script output
// (injection_state line + clone_err stderr lines) into a stable error class
// for decision evidence:
//
//   - cred_injection_missing: the helper could not run, or an auth-shaped
//     (or generic) failure while injection_state shows the helper missing /
//     token empty and no askpass form to fall back on. Checkout runs before
//     issuance, so this is the expected shape of an empty lease, not a
//     generic clone failure.
//   - cred_auth_failed: 401/403/Authentication failed/could not read
//     Username with injection present (or an askpass form in play).
//   - repo_not_found, network_unreachable: specific stderr shapes; these win
//     over missing-injection for network (injection would not fix DNS), but
//     an auth failure with missing injection is blamed on the injection.
//   - checkout_clone_failed: fallback.
func classifyCheckoutCloneFailure(code int, out string) string {
	state := parseInjectionState(out)
	injectionMissing := state != nil &&
		(state["helper"] == "missing" || state["token"] == "empty") &&
		state["askpass"] != "present"
	lower := strings.ToLower(out)
	containsAny := func(subs ...string) bool {
		for _, s := range subs {
			if strings.Contains(lower, s) {
				return true
			}
		}
		return false
	}
	if containsAny("cannot run cred-git-helper", "cred-git-helper: not found",
		"cred-git-helper: command not found", "clone_error=cred_injection_missing") {
		return "cred_injection_missing"
	}
	authShaped := containsAny("authentication failed", "could not read username",
		"invalid username or token", "returned error: 401", "returned error: 403",
		"permission denied (publickey")
	if authShaped {
		if injectionMissing {
			return "cred_injection_missing"
		}
		return "cred_auth_failed"
	}
	if containsAny("repository not found", "returned error: 404") ||
		(strings.Contains(lower, "repository '") && strings.Contains(lower, "not found")) {
		return "repo_not_found"
	}
	if containsAny("could not resolve host", "name or service not known",
		"temporary failure in name resolution", "failed to connect",
		"could not connect", "connection refused", "connection timed out",
		"network is unreachable", "operation timed out") {
		return "network_unreachable"
	}
	if injectionMissing {
		return "cred_injection_missing"
	}
	return "checkout_clone_failed"
}

// parseInjectionState extracts the script's injection_state= key=value line,
// or nil when absent (old script, or failure before any network operation).
func parseInjectionState(out string) map[string]string {
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "injection_state=") {
			continue
		}
		state := map[string]string{}
		for _, field := range strings.Fields(strings.TrimPrefix(line, "injection_state=")) {
			if k, v, ok := strings.Cut(field, "="); ok {
				state[k] = v
			}
		}
		return state
	}
	return nil
}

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

// checkoutCloneTier picks the repair recipe: a merge-bound session for
// this repo gets "full" (no shallow, no filter — merge ancestry checks
// must never run on a partial clone, PLAN §0:31 clone tiering); every
// other session keeps "partial" (tree:0 depth-1 single-branch). The
// declared repo must match the checkout repo, so a merge grant for one
// repo never widens another repo's repair clone.
func checkoutCloneTier(grants []credbroker.Grant, declaredRepo, repo string) string {
	if !credbroker.GrantsHaveMergeBinding(grants) {
		return "partial"
	}
	declared, err := credbroker.NormalizeRepoBinding(strings.TrimSpace(declaredRepo))
	if err != nil {
		return "partial"
	}
	target, err := credbroker.NormalizeRepoBinding(strings.TrimSpace(repo))
	if err != nil || declared != target {
		return "partial"
	}
	return "full"
}

// repairCheckoutByClone repairs the lease checkout over the lease's own git
// connection. It returns true when the repair script completed (the caller
// re-probes), false when it was not applicable or failed (the caller keeps the
// existing skip/quarantine behavior).
func (r *acpRunner) repairCheckoutByClone(ctx context.Context, c workspaceSyncClient, src workspaceSyncSource) bool {
	if r.credDispatch == nil {
		// Distinct from repo-unresolved: without the dispatch issuer there
		// is no folder map/spec to resolve a repo from at all, and no
		// capability will be issued for this session. Surface it as its
		// own evidence row instead of a generic unresolved repo.
		r.logf("DISPATCH-CHECKOUT-CLONE-SKIP trace=%s path=%s reason=cred-dispatch-disabled",
			r.cfg.trace, src.Remote)
		r.decisionf("checkout", "clone_skip", "cred_dispatch_disabled",
			"path=%s reason=cred-dispatch-disabled", src.Remote)
		return false
	}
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
	tier := "partial"
	if r.credDispatch != nil {
		tier = checkoutCloneTier(r.credDispatch.cfg.Spec.Grants, r.credDispatch.cfg.Spec.Repo, repo)
	}
	env, mode := checkoutCloneEnvFn(repo)
	var out bytes.Buffer
	pctx, cancel := context.WithTimeout(ctx, checkoutCloneTimeout)
	defer cancel()
	code, execErr := c.Exec(pctx, client.ExecReq{
		Argv:     []string{"/bin/sh", "-c", checkoutCloneScript, "sh", src.Remote, origin, push, tier},
		Cwd:      "/tmp",
		TimeoutS: int(checkoutCloneTimeout / time.Second),
		Env:      env,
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
		class := classifyCheckoutCloneFailure(code, out.String())
		r.logf("DISPATCH-CHECKOUT-CLONE-FAIL trace=%s path=%s repo=%s rc=%d class=%s mode=%s injection=env err=%v out=%s",
			r.cfg.trace, src.Remote, repo, code, class, mode, execErr, detail)
		r.decisionf("checkout", "clone_fail", class,
			"path=%s repo=%s rc=%d class=%s mode=%s injection=env err=%v",
			src.Remote, repo, code, class, mode, execErr)
		return false
	}
	r.logf("DISPATCH-CHECKOUT-CLONE-OK trace=%s path=%s repo=%s tier=%s mode=%s injection=env out=%s",
		r.cfg.trace, src.Remote, repo, tier, mode, detail)
	r.decisionf("checkout", "clone_ok", "-", "path=%s repo=%s tier=%s mode=%s injection=env", src.Remote, repo, tier, mode)
	return true
}
