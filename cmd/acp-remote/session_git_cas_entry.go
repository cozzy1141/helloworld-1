package main

// §2.3 flag canary 自检 + 全局 CAS sweep 生产入口（启用前自检）。
//
//   acp-remote -session-git-canary
//     跑 snapshotDedupZstdCanaryCheck 六项（含 default_off），JSON 输出，
//     全绿 exit 0。不改 BRIDGE_SESSION_GIT_SNAPSHOT_DEDUP_ZSTD 默认 off。
//   acp-remote -session-git-cas-sweep dry-run [-session-git-root DIR]
//     sweepSnapshotCAS dry-run：报孤儿清单，零删除（默认姿态）。
//   acp-remote -session-git-cas-sweep apply \
//       -session-git-cas-retention-v3 -session-git-cas-dry-run-clean \
//       [-session-git-cas-grace 24h]
//     真删须双断言过 casSweepEnableCheck：retention-v3=已部署 retention
//     认 v3/objects（本包 disk-retention.py 落地后由启用认领方确认），
//     dry-run-clean=最近一轮 dry-run 孤儿清单人工核过。缺一拒绝零删。
//     引用解析失败 sweep 本身 fail-closed。
//
// pack 攒段触发（packSnapshotObjects 调用点）未接：writer 自动攒段
// 与手动 pack 入口归启用认领方，见 REPORT 未接线认领。

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"
)

func (f *acpFlags) sessionGitSelfCheck() bool {
	return f != nil && (f.sessionGitCanary || f.sessionGitCasSweep != "")
}

func runSessionGitSelfCheck(f *acpFlags, out io.Writer) int {
	enc := json.NewEncoder(out)
	if f.sessionGitCanary {
		rep := snapshotDedupZstdCanaryCheck()
		checks := make([]map[string]any, 0, len(rep.Checks))
		for _, c := range rep.Checks {
			checks = append(checks, map[string]any{
				"name": c.Name, "ok": c.OK, "detail": c.Detail})
		}
		_ = enc.Encode(map[string]any{
			"event": "session_git_canary", "ok": rep.OK,
			"default_mode": rep.DefaultMode.String(), "checks": checks})
		if !rep.OK {
			return 1
		}
		if f.sessionGitCasSweep == "" {
			return 0
		}
	}
	mode := strings.ToLower(strings.TrimSpace(f.sessionGitCasSweep))
	if mode != "dry-run" && mode != "apply" {
		_ = enc.Encode(map[string]any{
			"event": "session_git_cas_sweep", "ok": false,
			"error": fmt.Sprintf("非法 -session-git-cas-sweep %q（应为 dry-run|apply）", f.sessionGitCasSweep)})
		return 2
	}
	root := strings.TrimSpace(f.sessionGitRoot)
	if root == "" {
		dir, err := sessionGitDirPath()
		if err != nil {
			_ = enc.Encode(map[string]any{
				"event": "session_git_cas_sweep", "ok": false,
				"error": err.Error()})
			return 2
		}
		root = dir
	}
	grace := f.sessionGitCasGrace
	if grace < 0 {
		grace = 0
	}
	if mode == "apply" {
		enable := casSweepEnableCheck(
			f.sessionGitCasRetentionV3, f.sessionGitCasDryRunClean)
		if !enable.OK {
			checks := make([]map[string]any, 0, len(enable.Checks))
			for _, c := range enable.Checks {
				checks = append(checks, map[string]any{
					"name": c.Name, "ok": c.OK, "detail": c.Detail})
			}
			_ = enc.Encode(map[string]any{
				"event": "session_git_cas_sweep", "ok": false,
				"mode": mode, "root": root, "deleted": 0,
				"error":  "casSweepEnableCheck 未过：真删须 -session-git-cas-retention-v3 与 -session-git-cas-dry-run-clean 双断言",
				"checks": checks})
			return 2
		}
	}
	rep, err := sweepSnapshotCAS(root, casSweepOptions{
		DryRun: mode == "dry-run",
		Grace:  grace,
		Now:    time.Now(),
	})
	if err != nil {
		_ = enc.Encode(map[string]any{
			"event": "session_git_cas_sweep", "ok": false,
			"mode": mode, "root": root, "deleted": rep.Deleted,
			"error": err.Error()})
		return 1
	}
	if rep.Orphans == nil {
		rep.Orphans = []casOrphan{}
	}
	_ = enc.Encode(map[string]any{
		"event": "session_git_cas_sweep", "ok": true,
		"mode": mode, "root": root, "grace": grace.String(),
		"referenced": rep.Referenced, "orphans": rep.Orphans,
		"young_orphans": rep.YoungOrphans, "deleted": rep.Deleted,
		"reclaimed_bytes": rep.ReclaimedBytes, "dry_run": rep.DryRun})
	return 0
}
