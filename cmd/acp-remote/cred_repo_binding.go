package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/credbroker"
)

// Repository binding for dispatch-time capabilities.
//
// A codeg folder is normally a git worktree. The capability must be scoped to
// that folder's repository, not to whichever repository happened to be in the
// static declaration (the production declaration is exact to bridge.git). We
// therefore resolve the folder repository first and keep the declaration only
// as a fallback for non-git folders. BRIDGE_CRED_REPO remains an explicit
// operator pin and wins over the folder.
//
// The folder's origin is a trusted local configuration in the control plane;
// the owner guard below prevents a folder with a typo/fork remote from
// silently escaping the owner named by the declaration. Exact repo bindings
// only: a resolved folder repo never contains a wildcard.

const (
	dispatchRepoSourceFolder      = "folder"
	dispatchRepoSourceDeclaration = "declaration"

	credLeaseTokenMapMaxBytes = 1 << 20
)

// selectDispatchRepo returns the exact repository a dispatch should be bound
// to, plus where the binding came from. It never returns a wildcard for a
// folder: a remote URL that is not a concrete repository is ignored and the
// declaration is used instead.
func selectDispatchRepo(ctx context.Context, localCwd, declared string, pinned bool) (repo, source string, err error) {
	declared = strings.TrimSpace(declared)
	if pinned {
		if declared == "" {
			return "", "", nil
		}
		return declared, dispatchRepoSourceDeclaration, nil
	}
	if localCwd != "" {
		if rawURL, ok := gitOriginURL(ctx, localCwd); ok {
			folderRepo, rerr := repoFromRemoteURL(rawURL)
			if rerr == nil {
				if derr := checkDeclaredOwner(declared, folderRepo); derr != nil {
					return "", "", derr
				}
				return folderRepo, dispatchRepoSourceFolder, nil
			}
		}
	}
	if declared != "" {
		return declared, dispatchRepoSourceDeclaration, nil
	}
	return "", "", nil
}

// checkDeclaredOwner refuses a folder repository whose owner differs from the
// declaration's owner. A declaration may be a wildcard repo under an exact
// owner; the owner segment is still meaningful. Unparseable legacy
// declarations are left to the broker to reject rather than turning them into
// a folder-selection failure.
func checkDeclaredOwner(declared, folderRepo string) error {
	declared = strings.TrimSpace(declared)
	if declared == "" {
		return nil
	}
	declaredOwner, err := credbroker.RepoBindingOwner(declared)
	if err != nil {
		return nil
	}
	folderOwner, err := credbroker.RepoBindingOwner(folderRepo)
	if err != nil {
		return err
	}
	if declaredOwner != folderOwner {
		return fmt.Errorf("folder repo %q owner %q differs from declared owner %q", folderRepo, folderOwner, declaredOwner)
	}
	return nil
}

// gitOriginURL reads the worktree's local origin without consulting global
// git config. It is intentionally bounded: this runs on the dispatch path and
// a broken repository must not stall a lane.
func gitOriginURL(ctx context.Context, dir string) (string, bool) {
	if ctx == nil {
		ctx = context.Background()
	}
	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(cctx, "git", "-C", dir, "config", "--local", "--get", "remote.origin.url").Output()
	if err != nil {
		return "", false
	}
	raw := strings.TrimSpace(string(out))
	return raw, raw != ""
}

// repoFromRemoteURL extracts owner/repo.git from the common remote forms:
// https(s), ssh/git URLs, scp-like git@host:owner/repo, and a bare
// owner/repo.git. Local filesystem remotes are refused; they do not identify a
// GitHub repository and must not be guessed from a parent directory name.
func repoFromRemoteURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", fmt.Errorf("remote URL is empty")
	}
	if strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, `\`) ||
		strings.HasPrefix(raw, "./") || strings.HasPrefix(raw, "../") ||
		strings.HasPrefix(raw, "~") {
		return "", fmt.Errorf("remote URL is a local path")
	}

	pathPart := raw
	if u, err := url.Parse(raw); err == nil && u.Scheme != "" {
		switch u.Scheme {
		case "file":
			return "", fmt.Errorf("remote URL uses file scheme")
		case "http", "https", "ssh", "git":
			if u.Host == "" {
				return "", fmt.Errorf("remote URL has no host")
			}
			pathPart = u.Path
		default:
			// scp-like host:path is parsed as an opaque URL by net/url.
			if u.Opaque != "" && u.Host == "" {
				pathPart = u.Opaque
			} else {
				pathPart = u.Path
			}
		}
	} else if i := strings.Index(raw, ":"); i > 0 && !strings.ContainsAny(raw[:i], `/\`) {
		// git@host:owner/repo.git (net/url rejects the '@' before the colon).
		pathPart = raw[i+1:]
	}

	pathPart = strings.Trim(pathPart, "/")
	if pathPart == "" {
		return "", fmt.Errorf("remote URL has no repository path")
	}
	parts := strings.Split(pathPart, "/")
	if len(parts) < 2 {
		return "", fmt.Errorf("remote URL does not name owner/repo")
	}
	owner, repo := parts[len(parts)-2], parts[len(parts)-1]
	if owner == "" || repo == "" {
		return "", fmt.Errorf("remote URL has an empty owner or repository segment")
	}
	return credbroker.NormalizeRepoBinding(owner + "/" + repo)
}

// credLeaseTokenMapFile is the operator-owned map from an exact repository to
// the 0600 token file of the parent lease that covers it. It is deliberately
// separate from the declaration: the declaration describes one fallback
// scope, while four exact leases (bridge, colab-lab, one-agent, newapi) each
// have their own token file.
type credLeaseTokenMapFile struct {
	Version int               `json:"version,omitempty"`
	Tokens  map[string]string `json:"tokens"`
}

// parseLeaseTokenMapFile validates the map at startup. Token contents are not
// read here; the selected file is read and mode-checked on every dispatch so
// lease rotation takes effect without restarting the runner.
func parseLeaseTokenMapFile(path string) (map[string]string, error) {
	if !filepath.IsAbs(path) {
		return nil, fmt.Errorf("lease token map path must be absolute")
	}
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, fmt.Errorf("lease token map: %w", err)
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("lease token map must not be a symlink")
	}
	if !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("lease token map is not a regular file")
	}
	if perm := fi.Mode().Perm(); perm&0o077 != 0 {
		return nil, fmt.Errorf("lease token map mode %04o is not 0600", perm)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("lease token map: %w", err)
	}
	if len(raw) > credLeaseTokenMapMaxBytes {
		return nil, fmt.Errorf("lease token map is larger than %d bytes", credLeaseTokenMapMaxBytes)
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var f credLeaseTokenMapFile
	if err := dec.Decode(&f); err != nil {
		return nil, fmt.Errorf("parse lease token map: %w", err)
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		if err == nil {
			return nil, fmt.Errorf("parse lease token map: trailing JSON value")
		}
		return nil, fmt.Errorf("parse lease token map: %w", err)
	}
	if f.Version != 0 && f.Version != 1 {
		return nil, fmt.Errorf("lease token map version %d is unsupported", f.Version)
	}
	if len(f.Tokens) == 0 {
		return nil, fmt.Errorf("lease token map has no tokens")
	}
	out := make(map[string]string, len(f.Tokens))
	for rawRepo, rawPath := range f.Tokens {
		repo, err := credbroker.NormalizeRepoBinding(rawRepo)
		if err != nil {
			return nil, fmt.Errorf("lease token map repo %q: %w", rawRepo, err)
		}
		if _, dup := out[repo]; dup {
			return nil, fmt.Errorf("lease token map has duplicate repo %q", repo)
		}
		tokenPath := strings.TrimSpace(rawPath)
		if tokenPath == "" {
			return nil, fmt.Errorf("lease token map repo %q has an empty token path", repo)
		}
		if !filepath.IsAbs(tokenPath) {
			return nil, fmt.Errorf("lease token map repo %q token path must be absolute", repo)
		}
		if filepath.Clean(tokenPath) != tokenPath {
			return nil, fmt.Errorf("lease token map repo %q token path is not clean", repo)
		}
		out[repo] = tokenPath
	}
	return out, nil
}

// leaseTokenFileForRepo chooses the parent lease token for the selected repo.
//
//   - A mapped exact repo always uses its own token.
//   - A folder repo that is not mapped and does not equal the declaration's
//     exact repo is refused rather than handed the declaration's token: that
//     would turn a missing mapping into an opaque broker 403.
//   - The single BRIDGE_CRED_LEASE_TOKEN_FILE remains the fallback for the
//     declaration repo and for non-git folders, preserving the old setup.
func (c credDispatchConfig) leaseTokenFileForRepo(repo, source string) (string, error) {
	repo = strings.TrimSpace(repo)
	if len(c.LeaseTokenFiles) > 0 {
		if canonical, ok := canonicalRepo(repo); ok {
			if p, ok := c.LeaseTokenFiles[canonical]; ok {
				return p, nil
			}
		}
		if source == dispatchRepoSourceFolder && !repoMatchesDeclaration(repo, c.Spec.Repo) {
			return "", fmt.Errorf("no lease token mapped for folder repo %q", repo)
		}
	}
	if c.LeaseTokenFile != "" {
		if source == dispatchRepoSourceFolder && repo != "" &&
			!repoMatchesDeclaration(repo, c.Spec.Repo) {
			return "", fmt.Errorf("folder repo %q differs from declared repo %q; add a lease token map entry",
				repo, strings.TrimSpace(c.Spec.Repo))
		}
		return c.LeaseTokenFile, nil
	}
	return "", fmt.Errorf("no lease token file configured for repo %q", repo)
}

func canonicalRepo(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
	}
	repo, err := credbroker.NormalizeRepoBinding(raw)
	if err != nil {
		return "", false
	}
	return repo, true
}

func repoMatchesDeclaration(repo, declared string) bool {
	declared = strings.TrimSpace(declared)
	if declared == "" {
		return false
	}
	if isWildcardRepoBinding(declared) {
		// The single fallback token may be backed by a wildcard lease; the
		// broker still narrows the child to the concrete folder repo.
		return true
	}
	a, ok := canonicalRepo(repo)
	if !ok {
		return false
	}
	b, ok := canonicalRepo(declared)
	if !ok {
		return false
	}
	return a == b
}

func isWildcardRepoBinding(raw string) bool {
	parts := strings.Split(strings.TrimSpace(raw), "/")
	return len(parts) == 2 && strings.Contains(parts[1], "*")
}
