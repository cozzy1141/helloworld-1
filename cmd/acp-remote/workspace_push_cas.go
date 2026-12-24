package main

// Workspace CAS 增量接线（流量落地 D，2026-12-24）。
//
// BRIDGE_WORKSPACE_PUSH_CAS 三档（0600 文件值优先，与其它 push 开关同链）：
//   - 未设置 / shadow（默认）：只计量。每次 push（shadow 与 on 都算）按
//     远端 manifest have 与本地 manifest want 做文件粒度 hash 差分，把
//     would-be 增量字节写进 sidecar + 一行日志，传输行为不变。先有数，
//     再决定打开增量传输——shadow 计量就是打开前的验收数据。
//   - on：have 确知存在时只传变更文件子集（PushFilesStream）；want=0
//     不传；have 缺失/未知/客户端不支持子集时回落全量并在 sidecar 记
//     fallback-full，绝不拿未知 have 做增量（少传比多传危险）。
//   - off：不计量、不增量（连本地 hash 扫描都省）。
// 非法值点名变量和值报错，绝不静默回落。
//
// 多 session 同仓去重：一期 have = 远端工作区 manifest，第一 session
// 推完 publish 后，第二 session 同仓 want=0（或只剩真变更）。跨远端目录
// 的 blob 复用需要执行端 CAS 物化器，属二期（archive.HaveSet 已支持
// 多清单并集，archive.Chunker 已预留 CDC 接口）；一期计量里
// cas_want_blob_bytes 给出物化器落地后的上线下限，
// cas_would_be_tar_bytes 是子集 tar 的精确上线字节，两者不混报。
//
// 删除：plan 计算 cas_delete_files，但一期 tar 通道不删远端文件
// （与现全量 push 语义一致：解包只覆盖不清理）；manifest publish 后
// 清单真相更新，残留文件靠既有清理路径。二期物化器按 Delete 执行。

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/stickland1101/bridge/internal/archive"
	"github.com/stickland1101/bridge/internal/client"
)

const envWorkspacePushCAS = "BRIDGE_WORKSPACE_PUSH_CAS"

type workspaceCASMode string

const (
	workspaceCASModeShadow workspaceCASMode = "shadow" // 默认：只计量
	workspaceCASModeOn     workspaceCASMode = "on"     // 计量 + 子集传输
	workspaceCASModeOff    workspaceCASMode = "off"
)

func parseWorkspaceCASMode(raw string) (workspaceCASMode, error) {
	switch v := strings.ToLower(strings.TrimSpace(raw)); v {
	case "", string(workspaceCASModeShadow):
		return workspaceCASModeShadow, nil
	case string(workspaceCASModeOn):
		return workspaceCASModeOn, nil
	case string(workspaceCASModeOff):
		return workspaceCASModeOff, nil
	default:
		return "", fmt.Errorf("%s 非法值 %q（支持 shadow|on|off）", envWorkspacePushCAS, strings.TrimSpace(raw))
	}
}

func (r *acpRunner) workspaceCASMode() (workspaceCASMode, error) {
	raw := ""
	if r != nil && r.f != nil {
		raw = r.f.lookupEnv(envWorkspacePushCAS)
	}
	return parseWorkspaceCASMode(raw)
}

// workspaceCASPushClient 是子集传输的可选能力：真实 client 实现，
// 旧替身/旧客户端没有时 CAS on 回落全量而不是报错。
type workspaceCASPushClient interface {
	PushFilesStream(ctx context.Context, localDir, remoteDir string, paths []string, maxBytes int64) (int64, error)
}

// casAssessment 是一次 have/want 评估：plan + have 可信度。
// haveState: present（远端清单读回并校验通过）| missing（确知无清单）|
// unknown（读失败/清单损坏——plan 按空 have 算只是上界，不得增量）。
type casAssessment struct {
	mode      workspaceCASMode
	haveState string
	plan      *archive.CASPlan
	err       error
}

// assessCAS 读远端 have 清单并与本地 want 差分。本地清单优先用调用方
// 已建好的（on 模式 caller 已 hash 过一遍），没有才现建。
func (r *acpRunner) assessCAS(ctx context.Context, c workspaceSyncClient,
	localCwd, remoteCwd string, local *archive.WorkspaceManifest) *casAssessment {
	mode, err := r.workspaceCASMode()
	if err != nil {
		return &casAssessment{err: err}
	}
	a := &casAssessment{mode: mode}
	if mode == workspaceCASModeOff {
		return a
	}
	if local == nil {
		lman, lerr := buildLocalWorkspaceManifest(localCwd)
		if lerr != nil {
			a.err = lerr
			return a
		}
		local = lman
	}
	var have *archive.WorkspaceManifest
	raw, gerr := c.GetFile(ctx, strings.TrimRight(remoteCwd, "/")+"/"+archive.WorkspaceManifestFile)
	switch {
	case gerr == nil:
		remote, perr := archive.ParseWorkspaceManifest(raw)
		if perr != nil {
			a.haveState = "unknown"
			a.err = perr
		} else {
			a.haveState = "present"
			have = remote
		}
	case errors.Is(gerr, client.ErrNotFound):
		a.haveState = "missing"
	default:
		a.haveState = "unknown"
		a.err = gerr
	}
	plan, perr := archive.PlanCAS(have, local)
	if perr != nil {
		a.err = perr
		return a
	}
	a.plan = plan
	return a
}

// applyToRecord 把计量写进 sidecar。wouldBeTarBytes<0 表示未精确计量
// （have 非 present 时 want≈全量，压缩计量无增量信息；或已真传子集，
// tar_bytes 本身就是实际值）。
func (a *casAssessment) applyToRecord(rec *workspacePushRecord, wouldBeTarBytes int64, transfer string) {
	if a == nil || a.mode == workspaceCASModeOff {
		return
	}
	rec.CASMode = string(a.mode)
	rec.CASHaveState = a.haveState
	rec.CASTransfer = transfer
	if a.err != nil {
		rec.CASError = redactSecrets(a.err.Error())
	}
	if a.plan == nil {
		return
	}
	p := a.plan
	wantFiles := p.WantFiles
	rec.CASWantFiles = &wantFiles
	rec.CASWantFileBytes = p.WantFileBytes
	rec.CASWantBlobs = p.WantBlobs
	rec.CASWantBlobBytes = p.WantBlobBytes
	rec.CASDedupSavedBytes = p.DedupSavedBytes
	rec.CASBlobReusePaths = p.BlobReusePaths
	rec.CASUnchangedFiles = p.UnchangedFiles
	rec.CASUnchangedBytes = p.UnchangedBytes
	rec.CASDeleteFiles = len(p.Delete)
	if wouldBeTarBytes >= 0 {
		rec.CASWouldBeTarBytes = wouldBeTarBytes
	}
}

// logLine 是计量的一行日志字段（与 sidecar 同口径，便于 grep 汇总）。
func (a *casAssessment) logLine(wouldBeTarBytes int64, transfer string) string {
	if a == nil || a.mode == workspaceCASModeOff {
		return ""
	}
	if a.plan == nil {
		return fmt.Sprintf("cas_mode=%s cas_have=%s cas_transfer=%s cas_err=%v", a.mode, a.haveState, transfer, a.err)
	}
	p := a.plan
	return fmt.Sprintf("cas_mode=%s cas_have=%s cas_transfer=%s cas_want_files=%d cas_want_blob_bytes=%d cas_would_be_tar_bytes=%d cas_unchanged_files=%d cas_delete_files=%d cas_dedup_saved_bytes=%d",
		a.mode, a.haveState, transfer, p.WantFiles, p.WantBlobBytes, wouldBeTarBytes, p.UnchangedFiles, len(p.Delete), p.DedupSavedBytes)
}
