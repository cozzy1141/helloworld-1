package main

// SPAWN-PARKED (2026-12-25): 池塌挂起 (suspend) 窗到期仍无健康租约时,
// 不再只写普通 blocked 终局, 而是写扩展 inbox blocked (PARKED 记录):
// 状态枚举不新增 (kind=blocked, marker=<code>_blocked 不变), 以
// state=PARKED + classification=pool-collapse-parked + evidence 字段区分,
// 并请求 owner 侧 (lanelledger) 入队 successor 票。successor_dispatch_id
// 在此确定性预计算, owner 侧以同一 id 入队, 双向对账靠它。
//
// prompt_ref 在 acp-remote 侧不可得 (派发 sink 持有): 显式写
// prompt_ref="" + prompt_ref_status=unavailable_in_acp_remote, 绝不用
// lastPromptText 冒充。owner 侧用 lanePromptRef 三源解析, 空则 skipped
// 可见, 不入队。

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/dispatch"
	"github.com/stickland1101/bridge/internal/laneinbox"
)

const (
	parkedState          = "PARKED"
	parkedClassification = "pool-collapse-parked"
	parkedPromptRefNA    = "unavailable_in_acp_remote"
)

// parkedSuccessorDispatchID 确定性预计算 successor 票的 dispatch_id:
// 有原 dispatch_id 用 parked-requeue:<原id>, 无则
// parked-requeue:<lane_id>:<external_id>; 超 128B 时 sha256 截断
// (仿 lanelledger laneSnapshotDispatchID 的 prefix+hex(sum[:24]) 形态),
// 保证 lane_queue dispatch_id 1..128B 约束内且跨重启/重放恒定。
func parkedSuccessorDispatchID(origDispatchID, laneID, externalID string) string {
	var id string
	if orig := strings.TrimSpace(origDispatchID); orig != "" {
		id = "parked-requeue:" + orig
	} else {
		id = "parked-requeue:" + strings.TrimSpace(laneID) + ":" + strings.TrimSpace(externalID)
	}
	if len(id) <= 128 {
		return id
	}
	sum := sha256.Sum256([]byte(id))
	return "parked-requeue:" + hex.EncodeToString(sum[:24])
}

// parkedCheckpointPointer 组装 checkpoint 指针: recoveryGitSnapshot() +
// checkpointRefFor()。快照缺失时 commit 显式 ""、status=no_snapshot,
// 不冒充已推; 有快照无 checkpoint commit 时 status=snapshot_only;
// 有 commit 才 status=pushed。
func (r *acpRunner) parkedCheckpointPointer() map[string]any {
	sid := ""
	trace := ""
	var envPairs []string
	if r != nil {
		sid = r.currentSID()
		envPairs = r.envPairs
		if r.cfg != nil {
			trace = r.cfg.trace
		}
	}
	ref, _ := checkpointRefFor(envPairs, trace, sid)
	cp := map[string]any{
		"ref":           ref,
		"commit":        "",
		"at":            int64(0),
		"status":        "no_snapshot",
		"snapshot_path": "",
		"repos":         []map[string]any{},
	}
	if r == nil {
		return cp
	}
	snap, snapPath := r.recoveryGitSnapshot()
	if snap == nil {
		return cp
	}
	cp["snapshot_path"] = snapPath
	commit := strings.TrimSpace(snap.CheckpointCommit)
	at := snap.CheckpointAt
	if strings.TrimSpace(snap.CheckpointRef) != "" {
		cp["ref"] = snap.CheckpointRef
	}
	repos := make([]map[string]any, 0, len(snap.Repos))
	for _, repo := range snap.Repos {
		if len(repos) >= 16 {
			break
		}
		repos = append(repos, map[string]any{
			"path":              repo.Path,
			"head":              repo.Head,
			"branch":            repo.Branch,
			"dirty":             repo.Dirty,
			"checkpoint_ref":    repo.CheckpointRef,
			"checkpoint_commit": repo.CheckpointCommit,
			"checkpoint_at":     repo.CheckpointAt,
		})
		if commit == "" && strings.TrimSpace(repo.CheckpointCommit) != "" {
			commit = strings.TrimSpace(repo.CheckpointCommit)
			at = repo.CheckpointAt
			if strings.TrimSpace(repo.CheckpointRef) != "" {
				cp["ref"] = repo.CheckpointRef
			}
		}
	}
	cp["repos"] = repos
	cp["commit"] = commit
	cp["at"] = at
	if commit != "" {
		cp["status"] = "pushed"
	} else {
		cp["status"] = "snapshot_only"
	}
	return cp
}

// noteMigrationParked 写 PARKED 扩展 blocked。调用方 (migrate.go 终局段)
// 已判定 parked 门: 曾进 suspend、transient、不可恢复、ctx 未取消、
// suspend deadline 已到期。operator cancel 不会走到这里。
func (r *acpRunner) noteMigrationParked(code, detail, msg string, parkedSince, suspendDeadline, nowDone, start time.Time) {
	lane := laneInboxLaneID()
	if lane == "" {
		return
	}
	ext := ""
	origDispatch := ""
	remoteCwd, localCwd := "", ""
	if r != nil {
		ext = r.currentSID()
		origDispatch = strings.TrimSpace(r.dispatchID)
		if r.cfg != nil {
			if ext == "" {
				ext = r.cfg.trace
			}
			remoteCwd = r.cfg.remoteCwd
			localCwd = r.cfg.localCwd
		}
	}
	if origDispatch == "" {
		origDispatch = dispatch.CleanDispatchID(os.Getenv("BRIDGE_DISPATCH_ID"))
	}
	if !laneInboxExtIDRe.MatchString(ext) {
		ext = lane
	}
	successorID := parkedSuccessorDispatchID(origDispatch, lane, ext)
	payload := map[string]any{
		"v":                     1,
		"lane_id":               lane,
		"external_id":           ext,
		"kind":                  "blocked",
		"marker":                clipRunes(code+"_blocked", 200),
		"summary":               clipRunes(fmt.Sprintf("%s: %s", code, msg), 4000),
		"error_code":            code,
		"trace":                 clipRunes(detail, 256),
		"state":                 parkedState,
		"classification":        parkedClassification,
		"requeue":               true,
		"successor_requested":   true,
		"successor_dispatch_id": successorID,
		"dispatch_id":           origDispatch,
		"parked_since_ms":       parkedSince.UnixMilli(),
		"suspend_deadline_ms":   suspendDeadline.UnixMilli(),
		"elapsed_ms":            nowDone.Sub(start).Milliseconds(),
		"checkpoint":            r.parkedCheckpointPointer(),
		"prompt_ref":            "",
		"prompt_ref_status":     parkedPromptRefNA,
		"remote_cwd":            remoteCwd,
		"local_cwd":             localCwd,
		"branch":                os.Getenv("BRIDGE_BRANCH"),
		"commit":                os.Getenv("BRIDGE_COMMIT"),
	}
	if err := writeLaneBlocked(laneinbox.DefaultRoot(), lane, payload); err != nil {
		if r != nil && r.logf != nil {
			r.logf("MIGRATE-PARKED-ERR lane=%s code=%s successor_dispatch_id=%s err=%v", lane, code, successorID, err)
		}
		return
	}
	if r != nil && r.logf != nil {
		r.logf("MIGRATE-PARKED lane=%s code=%s successor_dispatch_id=%s parked_since_ms=%d suspend_deadline_ms=%d",
			lane, code, successorID, parkedSince.UnixMilli(), suspendDeadline.UnixMilli())
	}
}
