package main

// 迁移时保留会话隔离目录（MIGRATION-PRESERVE-WORK-2048）：补 ffd8f6b 的边界。
//
// ffd8f6b（migrate_preserve.go）把控制面工作区的 git 未提交改动导出到
// 新租约 remoteCwd/.bridge-preserve/，但明确声明：remoteCwd 之外的执行端
// 隔离目录（如 /tmp/lane-<marker>/、旧主机上的 /work/<lane>-<host>/）不在
// 同步范围，丢失时只能靠 preserve-warn 事件事后发现。5213/5242/5244/5235
// 的复现正是这类隔离目录随旧租约一起消失、未推工作要重落盘。
//
// 本文件在每次迁移开始时（源租约的 executor HTTP API 往往还活着——死掉的
// 通常是 ACP 会话通道而非整台执行端）从源端收获隔离目录：
//   - 发现：/tmp/lane-*、/work/lane-* 中「本会话时间窗内创建/修改或名字含
//     本会话 trace」的目录，外加显式声明的 BRIDGE_PRESERVE_DIRS；
//   - 目录里有未提交改动的 git 仓库（深度 ≤2）且整目录 ≤128MiB 时，整目录
//     tar 到控制面暂存，再在新租约恢复到同名绝对路径，并核对恢复后
//     git status 条数与迁移前一致；
//   - 超限或 tar 失败时降级为既有口径：每个仓库的 diff patch（≤256KiB，
//     超限截断并告警）+ 未跟踪清单导出到新租约同名目录下的
//     .bridge-preserve/<trace>/，附 iso-manifest.json，绝不静默跳过；
//   - 源租约不可达时 harvest 标记 unreachable：调用方发
//     preserve-isolation-warn 事件并把路径提示写进恢复 prompt，
//     让恢复后的 agent 明确知道隔离目录可能留在旧主机上需向用户报告。
//
// 零回归口径：没有候选目录、或候选目录内仓库全干净时，目标端零动作、
// 零事件、resume prompt 零追加，和未引入本文件时行为一致。
import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/client"
)

const (
	// maxIsolationDirs 单次迁移最多收获的隔离目录数（按新近程度取舍）。
	maxIsolationDirs = 4
	// maxIsolationReposPerDir 每个隔离目录内清点的 git 仓库数上限。
	maxIsolationReposPerDir = 4
	// maxIsolationTarBytes 整目录 tar 恢复的上限；超限走 patch 降级并告警。
	maxIsolationTarBytes = 128 << 20
	// isolationSessionGrace 候选目录 mtime 的会话时间窗宽限。
	isolationSessionGrace = 5 * time.Minute
)

// isoSource 是源租约的最小能力（*client.Client 天然满足）。
type isoSource interface {
	Exec(ctx context.Context, r client.ExecReq, onEvent func(client.Event)) (int, error)
	GetTar(ctx context.Context, src string) (io.ReadCloser, error)
}

// isoTarget 是目标租约的最小能力（*client.Client 天然满足）。
type isoTarget interface {
	Exec(ctx context.Context, r client.ExecReq, onEvent func(client.Event)) (int, error)
	PutFile(ctx context.Context, remoteDir, name string, data []byte, mode int64) error
	PutTar(ctx context.Context, dest string, r io.Reader) error
}

func isoExec(ctx context.Context, c isoExecer, argv []string, cwd string, timeoutS int) (string, int, error) {
	var out strings.Builder
	code, err := c.Exec(ctx, client.ExecReq{Argv: argv, Cwd: cwd, TimeoutS: timeoutS},
		func(ev client.Event) { out.WriteString(ev.D) })
	return out.String(), code, err
}

type isoExecer interface {
	Exec(ctx context.Context, r client.ExecReq, onEvent func(client.Event)) (int, error)
}

// isoCandidate 是源端发现脚本输出的一条目录记录。
type isoCandidate struct {
	Path      string
	MtimeUnix int64
	SizeBytes int64
}

// isoRepo 是一次收获的仓库现场（迁移前）。
type isoRepo struct {
	Path           string
	Head           string
	Branch         string
	StatusLines    int
	Diff           string
	DiffTruncated  bool
	Untracked      []string
	UntrackedTrunc bool
}

func (r *isoRepo) dirty() bool { return r != nil && r.StatusLines > 0 }

// isoDirHarvest 是一个隔离目录的收获结果。
type isoDirHarvest struct {
	Path     string
	Size     int64
	Repos    []*isoRepo
	Spool    string // 控制面 tar 暂存文件；空 = 未整包收获（干净/超限/失败）
	Warnings []string
}

func (d *isoDirHarvest) dirty() bool {
	for _, r := range d.Repos {
		if r.dirty() {
			return true
		}
	}
	return false
}

// isolationHarvest 是一次迁移的源端收获总结果。
type isolationHarvest struct {
	Dirs        []*isoDirHarvest
	Unreachable bool
	Err         error
}

func (h *isolationHarvest) empty() bool {
	return h == nil || h.Unreachable || len(h.Dirs) == 0
}

// cleanup 删除控制面 tar 暂存（迁移轮结束时调用）。
func (h *isolationHarvest) cleanup() {
	if h == nil {
		return
	}
	for _, d := range h.Dirs {
		if d.Spool != "" {
			os.Remove(d.Spool)
			d.Spool = ""
		}
	}
}

// recoveryNote 是给恢复 prompt / 事件用的结论句（源不可达或降级时必非空）。
func (h *isolationHarvest) warnings() []string {
	var out []string
	if h == nil {
		return out
	}
	for _, d := range h.Dirs {
		out = append(out, d.Warnings...)
	}
	return out
}

// parseIsolationDiscovery 解析发现脚本输出：DIR\t<path>\t<mtime>\t<size>。
func parseIsolationDiscovery(out string) []isoCandidate {
	var res []isoCandidate
	seen := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Split(strings.TrimRight(line, "\r"), "\t")
		if len(f) != 4 || f[0] != "DIR" {
			continue
		}
		p := strings.TrimSpace(f[1])
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		mt, _ := strconv.ParseInt(strings.TrimSpace(f[2]), 10, 64)
		sz, _ := strconv.ParseInt(strings.TrimSpace(f[3]), 10, 64)
		res = append(res, isoCandidate{Path: p, MtimeUnix: mt, SizeBytes: sz})
	}
	return res
}

// selectIsolationDirs 纯函数：从发现结果里选出属于本会话的隔离目录。
// 入选条件（任一）：显式声明（BRIDGE_PRESERVE_DIRS）、名字含 trace、
// mtime 落在会话开始（减宽限）之后。排序：显式 > trace 命中 > mtime 新。
func selectIsolationDirs(cands []isoCandidate, trace string, explicit []string, sessionStart time.Time, capN int) []isoCandidate {
	exp := map[string]bool{}
	for _, e := range explicit {
		if e = strings.TrimSpace(e); e != "" {
			exp[e] = true
		}
	}
	cutoff := sessionStart.Add(-isolationSessionGrace).Unix()
	type scored struct {
		c     isoCandidate
		score int
	}
	var picked []scored
	for _, c := range cands {
		score := 0
		switch {
		case exp[c.Path]:
			score = 3
		case trace != "" && strings.Contains(path.Base(c.Path), trace):
			score = 2
		case sessionStart.IsZero() || c.MtimeUnix >= cutoff:
			score = 1
		default:
			continue
		}
		picked = append(picked, scored{c, score})
	}
	sort.SliceStable(picked, func(i, j int) bool {
		if picked[i].score != picked[j].score {
			return picked[i].score > picked[j].score
		}
		return picked[i].c.MtimeUnix > picked[j].c.MtimeUnix
	})
	if capN > 0 && len(picked) > capN {
		picked = picked[:capN]
	}
	out := make([]isoCandidate, len(picked))
	for i, p := range picked {
		out[i] = p.c
	}
	return out
}

// explicitPreserveDirs 从会话 env 里取 BRIDGE_PRESERVE_DIRS（冒号分隔绝对路径）。
func explicitPreserveDirs(envPairs []string) []string {
	for _, kv := range envPairs {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || k != "BRIDGE_PRESERVE_DIRS" {
			continue
		}
		var out []string
		for _, p := range strings.Split(v, ":") {
			if p = strings.TrimSpace(p); strings.HasPrefix(p, "/") && !strings.Contains(p, "..") {
				out = append(out, p)
			}
		}
		return out
	}
	return nil
}

// isoRepoScript 对单个仓库输出 @HEAD/@BRANCH/@STATUS/@UNTRACKED 分段。
const isoRepoScript = `
echo "@HEAD"; git -C "$1" rev-parse HEAD 2>/dev/null
echo "@BRANCH"; git -C "$1" rev-parse --abbrev-ref HEAD 2>/dev/null
echo "@STATUS"; git -C "$1" status --porcelain=v1 --untracked-files=normal 2>/dev/null
echo "@UNTRACKED"; git -C "$1" ls-files --others --exclude-standard 2>/dev/null
echo "@ENDMULTI"`

const (
	isoSectionHead      = "@HEAD"
	isoSectionBranch    = "@BRANCH"
	isoSectionStatus    = "@STATUS"
	isoSectionUntracked = "@UNTRACKED"
	isoSectionEnd       = "@ENDMULTI"
)

// parseIsoRepoOutput 解析 isoRepoScript 的分段输出（纯函数）。
func parseIsoRepoOutput(repoPath, out string) *isoRepo {
	r := &isoRepo{Path: repoPath}
	section := ""
	var statusLines, untrackedLines []string
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimRight(line, "\r")
		switch line {
		case isoSectionHead, isoSectionBranch, isoSectionStatus, isoSectionUntracked, isoSectionEnd:
			section = line
			continue
		}
		switch section {
		case isoSectionHead:
			if r.Head == "" {
				r.Head = strings.TrimSpace(line)
			}
		case isoSectionBranch:
			if r.Branch == "" {
				r.Branch = strings.TrimSpace(line)
			}
		case isoSectionStatus:
			if strings.TrimSpace(line) != "" {
				statusLines = append(statusLines, line)
			}
		case isoSectionUntracked:
			if strings.TrimSpace(line) != "" {
				untrackedLines = append(untrackedLines, line)
			}
		}
	}
	r.StatusLines = len(statusLines)
	r.Untracked, r.UntrackedTrunc = parseUntrackedOutput(strings.Join(untrackedLines, "\n"), maxPreservedUntracked)
	if len(r.Untracked) > 0 && r.StatusLines == 0 {
		r.StatusLines = len(r.Untracked)
	}
	return r
}

// harvestIsolation 从源租约收获隔离目录（见文件头注释）。源不可达不返回
// error：以 Unreachable 标记让调用方发事件 + 写恢复提示，绝不静默。
func harvestIsolation(ctx context.Context, src isoSource, trace string, explicit []string, sessionStart time.Time) *isolationHarvest {
	h := &isolationHarvest{}
	if src == nil {
		h.Unreachable = true
		h.Err = fmt.Errorf("no source client")
		return h
	}
	// 发现脚本：约定根 /tmp/lane-*、/work/lane-* 加显式路径（位置参数）。
	args := append([]string{}, explicit...)
	script := `for d in /tmp/lane-* /work/lane-*; do [ -d "$d" ] || continue; printf 'DIR\t%s\t%s\t%s\n' "$d" "$(stat -c %Y "$d" 2>/dev/null)" "$(du -s --block-size=1 "$d" 2>/dev/null | cut -f1)"; done; for d in "$@"; do [ -d "$d" ] || continue; printf 'DIR\t%s\t%s\t%s\n' "$d" "$(stat -c %Y "$d" 2>/dev/null)" "$(du -s --block-size=1 "$d" 2>/dev/null | cut -f1)"; done`
	argv := append([]string{"/bin/sh", "-c", script, "sh"}, args...)
	out, code, err := isoExec(ctx, src, argv, "/tmp", 30)
	if err != nil {
		h.Unreachable = true
		h.Err = err
		return h
	}
	if code != 0 && strings.TrimSpace(out) == "" {
		h.Unreachable = true
		h.Err = fmt.Errorf("isolation discovery exit %d", code)
		return h
	}
	cands := selectIsolationDirs(parseIsolationDiscovery(out), trace, explicit, sessionStart, maxIsolationDirs)
	for _, cand := range cands {
		d := &isoDirHarvest{Path: cand.Path, Size: cand.SizeBytes}
		harvestOneDir(ctx, src, d, explicit)
		h.Dirs = append(h.Dirs, d)
	}
	return h
}

func harvestOneDir(ctx context.Context, src isoSource, d *isoDirHarvest, explicit []string) {
	isExplicit := false
	for _, e := range explicit {
		if e == d.Path {
			isExplicit = true
		}
	}
	// 深度 ≤2 的 git 仓库（目录自身或直属子目录）。
	repoOut, code, err := isoExec(ctx, src,
		[]string{"/bin/sh", "-c", `
for r in "$1" "$1"/*/; do
  [ -e "$r/.git" ] || continue
  printf 'REPO\t%s\n' "${r%/}"
done`, "sh", d.Path}, "/tmp", 15)
	if err != nil || code != 0 {
		d.Warnings = append(d.Warnings, fmt.Sprintf(
			"isolation dir %s: repo discovery failed (err=%v exit=%d); contents not harvested", d.Path, err, code))
		return
	}
	var repoPaths []string
	for _, line := range strings.Split(repoOut, "\n") {
		if p, ok := strings.CutPrefix(strings.TrimRight(line, "\r"), "REPO\t"); ok && strings.TrimSpace(p) != "" {
			repoPaths = append(repoPaths, strings.TrimSpace(p))
		}
	}
	if len(repoPaths) > maxIsolationReposPerDir {
		d.Warnings = append(d.Warnings, fmt.Sprintf(
			"isolation dir %s: %d git repos found, only first %d harvested", d.Path, len(repoPaths), maxIsolationReposPerDir))
		repoPaths = repoPaths[:maxIsolationReposPerDir]
	}
	for _, rp := range repoPaths {
		repo := &isoRepo{Path: rp}
		if out, code, err := isoExec(ctx, src,
			[]string{"/bin/sh", "-c", isoRepoScript, "sh", rp}, "/tmp", 20); err == nil && code == 0 {
			repo = parseIsoRepoOutput(rp, out)
		} else {
			d.Warnings = append(d.Warnings, fmt.Sprintf(
				"isolation dir %s repo %s: status capture failed (err=%v exit=%d)", d.Path, rp, err, code))
		}
		if repo.Head != "" {
			// diff 单独抓：head -c 界定在 capture 上限，末尾探针判截断。
			diffOut, dcode, derr := isoExec(ctx, src,
				[]string{"/bin/sh", "-c", `git -C "$1" diff HEAD 2>/dev/null | head -c 262145; echo; echo "@DIFFEND"`, "sh", rp}, "/tmp", 20)
			if derr == nil && dcode == 0 {
				diffOut = strings.TrimSuffix(diffOut, "@DIFFEND\n")
				diffOut = strings.TrimSuffix(diffOut, "@DIFFEND")
				if len(diffOut) > gitSnapshotMaxDiff {
					repo.Diff = diffOut[:gitSnapshotMaxDiff]
					repo.DiffTruncated = true
					d.Warnings = append(d.Warnings, fmt.Sprintf(
						"isolation dir %s repo %s: diff exceeds %d bytes, patch export will be truncated evidence only", d.Path, rp, gitSnapshotMaxDiff))
				} else {
					repo.Diff = strings.TrimSuffix(diffOut, "\n")
				}
			}
		}
		d.Repos = append(d.Repos, repo)
	}
	if !d.dirty() && !isExplicit {
		return // 干净目录：零回归，不整包、不导出。
	}
	if d.Size > maxIsolationTarBytes {
		d.Warnings = append(d.Warnings, fmt.Sprintf(
			"isolation dir %s is %d bytes (> %d limit): full restore skipped, patch-level export only", d.Path, d.Size, maxIsolationTarBytes))
		return
	}
	spool, n, serr := spoolSourceTar(ctx, src, d.Path, maxIsolationTarBytes)
	if serr != nil {
		d.Warnings = append(d.Warnings, fmt.Sprintf(
			"isolation dir %s: tar harvest failed (%v); patch-level export only", d.Path, serr))
		return
	}
	d.Spool = spool
	d.Size = n
}

// spoolSourceTar 把源目录 tar.gz 流式落到控制面临时文件（上限封顶）。
func spoolSourceTar(ctx context.Context, src isoSource, remoteDir string, capBytes int64) (string, int64, error) {
	rc, err := src.GetTar(ctx, remoteDir)
	if err != nil {
		return "", 0, err
	}
	defer rc.Close()
	f, err := os.CreateTemp("", "bridge-iso-*.tar.gz")
	if err != nil {
		return "", 0, err
	}
	name := f.Name()
	n, err := io.Copy(f, io.LimitReader(rc, capBytes+1))
	cerr := f.Close()
	if err != nil {
		os.Remove(name)
		return "", 0, err
	}
	if cerr != nil {
		os.Remove(name)
		return "", 0, cerr
	}
	if n > capBytes {
		os.Remove(name)
		return "", n, fmt.Errorf("tar exceeds %d bytes", capBytes)
	}
	return name, n, nil
}

// isoManifest 是目标端同名目录下导出给后续 agent/人看的清单。
type isoManifest struct {
	Trace      string            `json:"trace"`
	SrcDir     string            `json:"src_dir"`
	Mode       string            `json:"mode"` // tar-restored | patch-export
	ExportedAt int64             `json:"exported_at_unix"`
	TotalBytes int64             `json:"total_bytes"`
	Repos      []isoManifestRepo `json:"repos,omitempty"`
	Warnings   []string          `json:"warnings,omitempty"`
}

type isoManifestRepo struct {
	Path           string   `json:"path"`
	Head           string   `json:"head,omitempty"`
	Branch         string   `json:"branch,omitempty"`
	StatusLines    int      `json:"status_lines"`
	DiffTruncated  bool     `json:"diff_truncated,omitempty"`
	Untracked      []string `json:"untracked,omitempty"`
	UntrackedTrunc bool     `json:"untracked_truncated,omitempty"`
}

// isoRestoreResult 是一次目标端恢复的结果；Note 非空必须进恢复 prompt。
type isoRestoreResult struct {
	Restored []string
	Patched  []string
	Warnings []string
	Note     string
}

// restoreIsolationWork 把收获结果落到目标租约（同名绝对路径）。源不可达时
// 只产出 note 与 warning，由调用方发事件并写进恢复提示——不静默。
func restoreIsolationWork(ctx context.Context, tgt isoTarget, h *isolationHarvest, trace string) (isoRestoreResult, error) {
	var res isoRestoreResult
	if tgt == nil {
		if h != nil && h.Unreachable {
			// warn 事件已在收获时由调用方发出，这里只补恢复提示。
			res.Note = unreachableIsoNote()
			return res, nil
		}
		return res, fmt.Errorf("isolation restore: no target client")
	}
	if h != nil && h.Unreachable {
		res.Note = unreachableIsoNote()
		return res, nil
	}
	if h.empty() {
		return res, nil
	}
	res.Warnings = append(res.Warnings, h.warnings()...)
	var firstErr error
	for _, d := range h.Dirs {
		if !d.dirty() && d.Spool == "" {
			continue // 干净目录跳过（tar 也没收获），零动作。
		}
		if d.Spool != "" {
			n, err := restoreSpoolDir(ctx, tgt, d)
			if err != nil {
				if firstErr == nil {
					firstErr = err
				}
				res.Warnings = append(res.Warnings, fmt.Sprintf("isolation dir %s restore failed: %v", d.Path, err))
				continue
			}
			res.Restored = append(res.Restored, d.Path)
			res.Warnings = append(res.Warnings, n...)
			continue
		}
		// patch 降级导出。
		warns, err := exportPatchDir(ctx, tgt, d, trace)
		res.Warnings = append(res.Warnings, warns...)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			res.Warnings = append(res.Warnings, fmt.Sprintf("isolation dir %s patch export failed: %v", d.Path, err))
			continue
		}
		res.Patched = append(res.Patched, d.Path)
	}
	res.Note = isoRestoreNote(res)
	return res, firstErr
}

func unreachableIsoWarning(trace string) string {
	return fmt.Sprintf("source lease unreachable at migration (trace=%s): isolation dirs under /tmp/lane-* on the old lease could NOT be harvested and may be lost with it; check the old host's same-named path before assuming work is gone", sanitizeTraceForPath(trace))
}

func unreachableIsoNote() string {
	return "注意：旧租约在迁移时不可达，你之前在 /tmp/lane-* 隔离目录里留下的未提交工作无法确认是否保留（可能还在旧主机同名路径上）。请先向用户报告这一情况，不要假设工作还在、也不要重做一遍掩盖丢失。"
}

func isoRestoreNote(res isoRestoreResult) string {
	var parts []string
	if len(res.Restored) > 0 {
		parts = append(parts, fmt.Sprintf(
			"迁移保留：旧租约隔离目录已恢复到新租约同名路径 %s，里面的 git 仓库未提交改动在那里（先对这些路径跑 git status 核对，再继续原任务）",
			strings.Join(res.Restored, "、")))
	}
	if len(res.Patched) > 0 {
		parts = append(parts, fmt.Sprintf(
			"迁移保留（降级）：%s 过大未整包迁移，每个仓库的 patch 与未跟踪清单已导出到同名目录的 .bridge-preserve/<trace>/（含 iso-manifest.json），按清单恢复前先核对",
			strings.Join(res.Patched, "、")))
	}
	return strings.Join(parts, "；")
}

// restoreSpoolDir 整包恢复并核对每个仓库恢复后 git status 条数。
func restoreSpoolDir(ctx context.Context, tgt isoTarget, d *isoDirHarvest) ([]string, error) {
	var warns []string
	f, err := os.Open(d.Spool)
	if err != nil {
		return warns, err
	}
	defer f.Close()
	if err := tgt.PutTar(ctx, d.Path, f); err != nil {
		return warns, fmt.Errorf("put tar to %s: %w", d.Path, err)
	}
	for _, r := range d.Repos {
		if r.Head == "" {
			continue
		}
		out, code, err := isoExec(ctx, tgt,
			[]string{"/bin/sh", "-c", `git -C "$1" status --porcelain=v1 --untracked-files=normal 2>/dev/null | wc -l`, "sh", r.Path}, "/tmp", 20)
		if err != nil || code != 0 {
			warns = append(warns, fmt.Sprintf(
				"restored %s repo %s: post-restore git status probe failed (err=%v exit=%d)", d.Path, r.Path, err, code))
			continue
		}
		got, _ := strconv.Atoi(strings.TrimSpace(out))
		if got != r.StatusLines {
			warns = append(warns, fmt.Sprintf(
				"restored %s repo %s: git status lines before=%d after=%d (mismatch — verify manually before trusting uncommitted work there)",
				d.Path, r.Path, r.StatusLines, got))
		}
	}
	return warns, nil
}

// exportPatchDir patch 降级导出：目标同名目录 .bridge-preserve/<trace>/。
func exportPatchDir(ctx context.Context, tgt isoTarget, d *isoDirHarvest, trace string) ([]string, error) {
	var warns []string
	dir := path.Join(d.Path, ".bridge-preserve", sanitizeTraceForPath(trace))
	if _, code, err := isoExec(ctx, tgt,
		[]string{"/bin/sh", "-c", `mkdir -p "$1"`, "sh", dir}, "/tmp", 15); err != nil {
		return warns, fmt.Errorf("mkdir %s: %w", dir, err)
	} else if code != 0 {
		return warns, fmt.Errorf("mkdir %s exit %d", dir, code)
	}
	man := isoManifest{
		Trace: trace, SrcDir: d.Path, Mode: "patch-export",
		ExportedAt: time.Now().Unix(), TotalBytes: d.Size, Warnings: d.Warnings,
	}
	warns = append(warns, fmt.Sprintf(
		"isolation dir %s: patch-level export to %s (full restore skipped/failed)", d.Path, dir))
	for i, r := range d.Repos {
		man.Repos = append(man.Repos, isoManifestRepo{
			Path: r.Path, Head: r.Head, Branch: r.Branch, StatusLines: r.StatusLines,
			DiffTruncated: r.DiffTruncated, Untracked: r.Untracked, UntrackedTrunc: r.UntrackedTrunc,
		})
		if r.Diff == "" && len(r.Untracked) == 0 {
			continue
		}
		name := fmt.Sprintf("work-%d.patch", i)
		if err := tgt.PutFile(ctx, dir, name, []byte(r.Diff), 0o644); err != nil {
			return warns, fmt.Errorf("upload %s: %w", name, err)
		}
		txtName := fmt.Sprintf("untracked-%d.txt", i)
		if err := tgt.PutFile(ctx, dir, txtName, []byte(strings.Join(r.Untracked, "\n")), 0o644); err != nil {
			return warns, fmt.Errorf("upload %s: %w", txtName, err)
		}
	}
	raw, err := json.MarshalIndent(man, "", "  ")
	if err != nil {
		return warns, err
	}
	if err := tgt.PutFile(ctx, dir, "iso-manifest.json", append(raw, '\n'), 0o644); err != nil {
		return warns, fmt.Errorf("upload iso-manifest.json: %w", err)
	}
	return warns, nil
}

// harvestSourceIsolation 是 migrateSessionRound 的入口包装：从 runner 取
// trace / 显式目录 / 会话开始时间，源端不可达时只记日志（事件由调用方发）。
func (r *acpRunner) harvestSourceIsolation(ctx context.Context, src *client.Client) *isolationHarvest {
	trace := ""
	if r.cfg != nil {
		trace = r.cfg.trace
	}
	var srcI isoSource
	if src != nil {
		srcI = src
	}
	// 收获整体设限：源端半死（连得上不回话）不能吃掉迁移预算。
	hctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	h := harvestIsolation(hctx, srcI, trace, explicitPreserveDirs(r.envPairs), r.startedAt)
	if h.Unreachable {
		r.logf("MIGRATE-PRESERVE-ISO-UNREACHABLE trace=%s err=%v（旧租约隔离目录无法收获，将在恢复提示中告知）", trace, h.Err)
	} else if len(h.Dirs) > 0 {
		r.logf("MIGRATE-PRESERVE-ISO-HARVEST trace=%s dirs=%d warnings=%s", trace, len(h.Dirs), strings.Join(h.warnings(), "; "))
	}
	return h
}
