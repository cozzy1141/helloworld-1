package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// provisionRow is one structured result line of a batch workspace provision.
// A failed row never blocks the remaining repos.
type provisionRow struct {
	Path   string
	Repo   string
	OK     bool
	Reason string
	Millis int64
}

func (row provisionRow) String() string {
	return fmt.Sprintf("WSYNC-PROVISION path=%s repo=%s ok=%t reason=%s ms=%d",
		row.Path, row.Repo, row.OK, row.Reason, row.Millis)
}

// provisionWorkspaces batch-repairs every repo checkout under workRoot on a
// fresh lease (wsync four-repo provisioning). The repo list is the operator
// folder map (BRIDGE_CRED_FOLDER_REPO_MAP -> FolderRepos), the same source
// checkoutRepoForPath resolves against; entries under workRoot win so the
// duplicate /home/<repo> spellings do not double-provision. Each repo reuses
// repairCheckoutByClone (partial clone tree:0 + dual-URL, idempotent,
// non-destructive); one failure is recorded and the batch continues.
func (r *acpRunner) provisionWorkspaces(ctx context.Context, c workspaceSyncClient, workRoot string) []provisionRow {
	if r == nil || r.credDispatch == nil {
		return []provisionRow{{Path: workRoot, OK: false, Reason: "cred_dispatch_unavailable"}}
	}
	workRoot = filepath.Clean(strings.TrimSpace(workRoot))
	paths := make([]string, 0, len(r.credDispatch.cfg.FolderRepos))
	for path := range r.credDispatch.cfg.FolderRepos {
		clean := filepath.Clean(path)
		if workRoot != "" && workRoot != "." &&
			clean != workRoot && !strings.HasPrefix(clean, workRoot+string(filepath.Separator)) {
			continue
		}
		paths = append(paths, clean)
	}
	sort.Strings(paths)
	rows := make([]provisionRow, 0, len(paths))
	for _, path := range paths {
		repo := r.credDispatch.cfg.FolderRepos[path]
		start := time.Now()
		ok := r.repairCheckoutByClone(ctx, c, workspaceSyncSource{Remote: path})
		reason := "repaired_or_ready"
		if !ok {
			reason = "repair_failed"
		}
		row := provisionRow{Path: path, Repo: repo, OK: ok, Reason: reason,
			Millis: time.Since(start).Milliseconds()}
		if r.logf != nil && r.cfg != nil {
			r.logf("%s trace=%s", row.String(), r.cfg.trace)
		}
		rows = append(rows, row)
	}
	return rows
}

// provisionOnce dedups batch provisioning per (backend, instance, workRoot)
// within this process; a fresh lease instance provisions again.
var provisionOnce sync.Map

// maybeProvisionWorkspaces is the spawn-entry wiring for provisionWorkspaces,
// called from ensureCheckoutReadyFor before the checkout gate. Default off
// (BRIDGE_WSYNC_PROVISION unset/0/off): wired but not enabled, returns nil
// and touches nothing. Enabled (1/true/on): provisions all folder-map repos
// under the gate remote's parent once per lease instance; failures are
// logged as WSYNC-PROVISION rows and never block the gate.
func (r *acpRunner) maybeProvisionWorkspaces(ctx context.Context, c workspaceSyncClient, backend, instanceID, gateRemote string) []provisionRow {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_WSYNC_PROVISION"))) {
	case "1", "true", "on":
	default:
		return nil
	}
	workRoot := filepath.Dir(filepath.Clean(gateRemote))
	key := backend + "|" + instanceID + "|" + workRoot
	if _, loaded := provisionOnce.LoadOrStore(key, struct{}{}); loaded {
		return nil
	}
	return r.provisionWorkspaces(ctx, c, workRoot)
}
