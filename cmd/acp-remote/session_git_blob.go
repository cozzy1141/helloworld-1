package main

// session-git blob 接线最小包：capture 写入时把大字符串字段
// （≥blobcas.ExtractThreshold=8KiB，沿 blob-cas 包阈值）抽进全局
// blob CAS（<session-git>/blob-cas，worktree 外、跨 session 一份），
// 快照里只留 {"$blob":"sha256:<hex>","bytes":N} 引用；读端
// （latestControlPlaneSnapshot，restore 消费同一份 gitSnapshot）见
// marker 即 Expand 还原，与 flag 无关——旧内联快照无 marker 原样读，
// flag 回滚后已抽 blob 的快照仍可读。
//
// flag BRIDGE_SESSION_GIT_BLOB_CAS：默认 off（未知值回 off，生产
// 行为不变）；shadow 只观测打 SESSION-GIT-BLOB-SHADOW 账行、不写
// CAS 不改落盘；on 才抽取。启用认领：先跑 snapshotBlobCanaryCheck
// 全绿 → shadow 一窗看账行 → 翻 on；blob 孤儿回收归 retention
// 标记 + blobcas.Sweep（writer 不删，防误删他人引用）。

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/stickland1101/bridge/internal/blobcas"
)

// blobCASOnce/blobCASInst: BRIDGE_BLOB_CAS 接线单例占位（test 重置用）。
// 写/读路径按次解析 env+root（不缓存 store），env 翻转/回滚即时生效、
// 跨 test 不串 root；单例变量保留兼容既有重置点。
var (
	blobCASOnce sync.Once
	blobCASInst any
)

// snapshotBlobModeEffective 合并两道既有门：session-git 专属
// BRIDGE_SESSION_GIT_BLOB_CAS 与全局 BRIDGE_BLOB_CAS（blobcaswire 四
// 消费者之一即 session-git）。任一 on => on，否则任一 shadow => shadow，
// 默认/未知值 off。shadow 永不改字节、不写 CAS。
func snapshotBlobModeEffective() snapshotBlobMode {
	a := snapshotBlobModeFromEnv(os.Getenv)
	b := snapshotBlobOff
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_BLOB_CAS"))) {
	case "shadow", "compare", "measure", "count":
		b = snapshotBlobShadow
	case "on", "1", "true", "yes", "enable", "enabled":
		b = snapshotBlobOn
	}
	if a == snapshotBlobOn || b == snapshotBlobOn {
		return snapshotBlobOn
	}
	if a == snapshotBlobShadow || b == snapshotBlobShadow {
		return snapshotBlobShadow
	}
	return snapshotBlobOff
}

// snapshotBlobRoots 候选 CAS 根（去重、保序）：显式 BRIDGE_BLOB_CAS_ROOT
// 优先，其次 session-git 根下 blob-cas。写用首选根；读逐根试 Expand，
// flag/root 回滚后已抽快照仍可读。
func snapshotBlobRoots(dir string) []string {
	var roots []string
	if r := strings.TrimSpace(os.Getenv("BRIDGE_BLOB_CAS_ROOT")); r != "" {
		roots = append(roots, r)
	}
	def := snapshotBlobStoreRoot(dir)
	found := false
	for _, r := range roots {
		if r == def {
			found = true
		}
	}
	if !found {
		roots = append(roots, def)
	}
	return roots
}

type snapshotBlobMode int

const (
	snapshotBlobOff snapshotBlobMode = iota
	snapshotBlobShadow
	snapshotBlobOn
)

const snapshotBlobEnv = "BRIDGE_SESSION_GIT_BLOB_CAS"

func (m snapshotBlobMode) String() string {
	switch m {
	case snapshotBlobShadow:
		return "shadow"
	case snapshotBlobOn:
		return "on"
	default:
		return "off"
	}
}

func snapshotBlobModeFromEnv(getenv func(string) string) snapshotBlobMode {
	switch strings.ToLower(strings.TrimSpace(getenv(snapshotBlobEnv))) {
	case "shadow", "compare":
		return snapshotBlobShadow
	case "on", "1", "true", "yes":
		return snapshotBlobOn
	default:
		// 空、off/0/false 以及任何拼错的值都回默认关闭。
		return snapshotBlobOff
	}
}

// snapshotBlobStoreRoot 是全局 blob CAS 根：session-git 根下与 v3
// objects/ 并列，跨 session 共用一份物理 blob。
func snapshotBlobStoreRoot(dir string) string {
	return filepath.Join(dir, "blob-cas")
}

// countExtractableBlobs 数 payload 里可抽的大字符串字段数与总字节
// （shadow 观测账；on 时即实际抽取字段账，重复内容逐字段计、物理一份）。
func countExtractableBlobs(payload []byte) (refs int, total int64) {
	var v any
	if json.Unmarshal(payload, &v) != nil {
		return 0, 0
	}
	var walk func(any)
	walk = func(x any) {
		switch t := x.(type) {
		case string:
			if len(t) >= blobcas.ExtractThreshold {
				refs++
				total += int64(len(t))
			}
		case map[string]any:
			for _, e := range t {
				walk(e)
			}
		case []any:
			for _, e := range t {
				walk(e)
			}
		}
	}
	walk(v)
	return refs, total
}

// extractSnapshotPayloadBlobs 把 payload 大字段抽进全局 CAS，返回
// 只含 $blob 引用的 payload 与抽取账。无大字段时原样返回。
func extractSnapshotPayloadBlobs(dir string, payload []byte) ([]byte, int, int64, error) {
	return extractSnapshotPayloadBlobsRoot(snapshotBlobRoots(dir)[0], payload)
}

func extractSnapshotPayloadBlobsRoot(root string, payload []byte) ([]byte, int, int64, error) {
	refs, total := countExtractableBlobs(payload)
	if refs == 0 {
		return payload, 0, 0, nil
	}
	store, err := blobcas.Open(root)
	if err != nil {
		return nil, 0, 0, err
	}
	out, err := blobcas.ExtractLine(payload, store)
	if err != nil {
		return nil, 0, 0, err
	}
	return out, refs, total, nil
}

// expandSnapshotPayloadBlobs 还原 $blob 引用；无 marker（旧内联）
// 逐字节原样返回，不打开 store。
func expandSnapshotPayloadBlobs(dir string, plain []byte) ([]byte, error) {
	if !bytes.Contains(plain, []byte(`"$blob"`)) {
		return plain, nil
	}
	var lastErr error
	for _, root := range snapshotBlobRoots(dir) {
		store, err := blobcas.Open(root)
		if err != nil {
			lastErr = err
			continue
		}
		out, err := blobcas.ExpandLine(plain, store)
		if err == nil {
			return out, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

// applyBlobShadowObservation 给 shadow 模式补账行：只数可抽字段，
// 不写 CAS、不改落盘。
func applyBlobShadowObservation(snap *gitSnapshot, stats *snapshotWriteStats) {
	data, err := json.Marshal(snap)
	if err != nil {
		return
	}
	refs, total := countExtractableBlobs(data)
	stats.BlobRefs = refs
	stats.BlobBytes = total
	line := fmt.Sprintf("SESSION-GIT-BLOB-SHADOW trace=%s sid=%s blob_refs=%d blob_bytes=%d threshold=%d mode=shadow",
		snap.Trace, snap.SID, refs, total, blobcas.ExtractThreshold)
	if stats.ShadowLine != "" {
		stats.ShadowLine += " " + line
	} else {
		stats.ShadowLine = line
	}
}

// —— flag canary 自检（翻 BRIDGE_SESSION_GIT_BLOB_CAS 前置）——

type snapshotBlobCanaryReport struct {
	OK          bool
	DefaultMode snapshotBlobMode
	Checks      []snapshotCanaryCheck
}

func snapshotBlobCanaryCheck() snapshotBlobCanaryReport {
	rep := snapshotBlobCanaryReport{DefaultMode: snapshotBlobModeFromEnv(func(string) string { return "" })}
	add := func(name string, ok bool, detail string) {
		rep.Checks = append(rep.Checks, snapshotCanaryCheck{Name: name, OK: ok, Detail: detail})
	}
	add("default_off", rep.DefaultMode == snapshotBlobOff, "env 未设时必须 off")
	dir, err := os.MkdirTemp("", "session-git-blob-canary-*")
	if err != nil {
		add("extract_expand_roundtrip", false, err.Error())
		return rep
	}
	defer os.RemoveAll(dir)
	big := strings.Repeat("canary-blob-payload\n", 1024) // 20KiB > 8KiB 阈值
	snap := &gitSnapshot{Head: "canary", Branch: "b", Dirty: true, Diff: big, At: 1700000000}
	payload, err := json.Marshal(snap)
	if err != nil {
		add("extract_expand_roundtrip", false, err.Error())
		return rep
	}
	extracted, refs, _, xerr := extractSnapshotPayloadBlobsRoot(snapshotBlobStoreRoot(dir), payload)
	roundtrip := false
	if xerr == nil && refs == 1 && bytes.Contains(extracted, []byte(`"$blob":"sha256:`)) &&
		!bytes.Contains(extracted, []byte("canary-blob-payload")) {
		if expanded, eerr := expandSnapshotPayloadBlobs(dir, extracted); eerr == nil {
			var back gitSnapshot
			roundtrip = json.Unmarshal(expanded, &back) == nil && back.Diff == big && back.Head == "canary"
		}
	}
	add("extract_expand_roundtrip", roundtrip, fmt.Sprintf("refs=%d err=%v", refs, xerr))
	// one_physical_copy：同内容再抽一次，manifest 仍一份。
	_, _, _, _ = extractSnapshotPayloadBlobsRoot(snapshotBlobStoreRoot(dir), payload)
	manifests := 0
	_ = filepath.Walk(snapshotBlobStoreRoot(dir), func(p string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() && strings.HasSuffix(p, ".json") {
			manifests++
		}
		return nil
	})
	add("one_physical_copy", manifests == 1, fmt.Sprintf("manifests=%d", manifests))
	// old_inline_passthrough：无 marker 旧内联逐字节原样。
	inline := []byte(`{"head":"old","diff":"inline"}` + "\n")
	out, perr := expandSnapshotPayloadBlobs(dir, inline)
	add("old_inline_passthrough", perr == nil && bytes.Equal(out, inline), "旧内联无 marker 原样读")
	rep.OK = true
	for _, c := range rep.Checks {
		if !c.OK {
			rep.OK = false
		}
	}
	return rep
}
