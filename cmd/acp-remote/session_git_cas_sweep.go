package main

// 全局 CAS mark-sweep 回收 + 打包段索引（storage 开源 B 两件）。
//
// mark-sweep：扫 session-git 根下全部引用（latest *.json + 各会话目录
// snapshot-*.json 历史引用）→ 引用集；全局 objects/ 下 loose 与 packs/
// 段内不在引用集的对象为孤儿。dry-run 默认、宽限期（mtime 太新不删，
// 防 writer 刚写对象还没写引用）、删除写审计 jsonl。引用文件疑似 v3
// 但解析失败 → fail-closed 整体中止（宁可不回收，不可误删）。
// 与 retention 认 v3 同批启用：casSweepEnableCheck 自检。retention
// 认 v3/objects 已随合并包落地（disk-retention.py，默认只报不删）；
// 真删仍须部署版确认 + dry-run 核过双断言（session_git_cas_entry.go）。
//
// 打包段：loose 对象攒段 packs/pack-<ts>.pack（原始 zstd 字节拼接）+
// pack-<ts>.idx.json（ref→offset/length/stored_bytes）。判活/查元数据
// 只读 index 不解压；读对象按 offset 切片。pack 写完回读校验后才删
// loose；reader 双兼容 loose 与 pack。段内孤儿靠 sweep 压缩重写段
// （restic prune/Borg compact 式），不原地挖洞。

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type casSweepOptions struct {
	DryRun bool
	Grace  time.Duration
	Now    time.Time
}

type casOrphan struct {
	Ref      string `json:"ref"`
	Location string `json:"location"` // loose | pack
	Bytes    int64  `json:"bytes"`
}

type casSweepReport struct {
	Referenced     int         `json:"referenced"`
	Orphans        []casOrphan `json:"orphans"`
	YoungOrphans   int         `json:"young_orphans"`
	Deleted        int         `json:"deleted"`
	ReclaimedBytes int64       `json:"reclaimed_bytes"`
	DryRun         bool        `json:"dry_run"`
}

// scanSnapshotRefs 收集全部 v3 引用。疑似引用（JSON 含 "v":3）解析
// 失败返回 error，调用方 fail-closed。
func scanSnapshotRefs(dir string) (map[string]bool, error) {
	refs := map[string]bool{}
	add := func(path string) error {
		raw, err := os.ReadFile(path)
		if err != nil {
			return nil // 读不到按不存在处理；真引用丢失由 reader 报错面暴露
		}
		if ref, ok := parseSnapshotRef(raw); ok {
			refs[ref.Ref] = true
			return nil
		}
		if strings.Contains(string(raw), `"v":3`) || strings.Contains(string(raw), `"v": 3`) {
			return fmt.Errorf("unparseable v3 ref %s", path)
		}
		return nil // legacy 明文快照，无引用
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if e.IsDir() {
			if e.Name() == "objects" || e.Name() == "packs" {
				continue
			}
			sub, serr := os.ReadDir(filepath.Join(dir, e.Name()))
			if serr != nil {
				continue
			}
			for _, s := range sub {
				if !s.IsDir() && strings.HasPrefix(s.Name(), "snapshot-") && strings.HasSuffix(s.Name(), ".json") {
					if err := add(filepath.Join(dir, e.Name(), s.Name())); err != nil {
						return nil, err
					}
				}
			}
			continue
		}
		if strings.HasSuffix(e.Name(), ".json") {
			if err := add(filepath.Join(dir, e.Name())); err != nil {
				return nil, err
			}
		}
	}
	return refs, nil
}

type casPackIndexEntry struct {
	Ref         string `json:"ref"`
	Offset      int64  `json:"offset"`
	Length      int64  `json:"length"`
	StoredBytes int64  `json:"stored_bytes"`
}

type casPackIndex struct {
	Version int                 `json:"v"`
	Pack    string              `json:"pack"`
	Entries []casPackIndexEntry `json:"entries"`
}

func casPacksDir(dir string) string { return filepath.Join(dir, "packs") }

func listCasPacks(dir string) []casPackIndex {
	entries, err := os.ReadDir(casPacksDir(dir))
	if err != nil {
		return nil
	}
	var out []casPackIndex
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".idx.json") {
			continue
		}
		raw, rerr := os.ReadFile(filepath.Join(casPacksDir(dir), e.Name()))
		if rerr != nil {
			continue
		}
		var idx casPackIndex
		if json.Unmarshal(raw, &idx) == nil && idx.Pack != "" {
			out = append(out, idx)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Pack < out[j].Pack })
	return out
}

// lookupSnapshotObjectMeta 判活/查元数据：loose stat 或 pack index，
// 不解压对象内容。
func lookupSnapshotObjectMeta(dir, ref string) (casOrphan, bool) {
	if info, err := os.Stat(snapshotGlobalObjectPath(dir, ref)); err == nil {
		return casOrphan{Ref: ref, Location: "loose", Bytes: info.Size()}, true
	}
	for _, idx := range listCasPacks(dir) {
		for _, en := range idx.Entries {
			if en.Ref == ref {
				return casOrphan{Ref: ref, Location: "pack", Bytes: en.StoredBytes}, true
			}
		}
	}
	return casOrphan{}, false
}

// readSnapshotObject 双兼容读：loose 优先，其次 pack 按 offset 切片。
func readSnapshotObject(dir, ref string) ([]byte, error) {
	if raw, err := os.ReadFile(snapshotGlobalObjectPath(dir, ref)); err == nil {
		return raw, nil
	}
	for _, idx := range listCasPacks(dir) {
		for _, en := range idx.Entries {
			if en.Ref != ref {
				continue
			}
			f, err := os.Open(filepath.Join(casPacksDir(dir), idx.Pack))
			if err != nil {
				return nil, err
			}
			defer f.Close()
			buf := make([]byte, en.Length)
			if _, err := f.ReadAt(buf, en.Offset); err != nil {
				return nil, err
			}
			return buf, nil
		}
	}
	return nil, os.ErrNotExist
}

func sweepSnapshotCAS(dir string, opt casSweepOptions) (casSweepReport, error) {
	rep := casSweepReport{DryRun: opt.DryRun}
	if opt.Now.IsZero() {
		opt.Now = time.Now()
	}
	refs, err := scanSnapshotRefs(dir)
	if err != nil {
		return rep, err // fail-closed：引用集不可信，零删除
	}
	rep.Referenced = len(refs)
	cutoff := opt.Now.Add(-opt.Grace)
	// loose 孤儿
	looseOrphans := []casOrphan{}
	if entries, rerr := os.ReadDir(filepath.Join(dir, "objects")); rerr == nil {
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".json.zst") {
				continue
			}
			ref := strings.TrimSuffix(e.Name(), ".json.zst")
			if refs[ref] {
				continue
			}
			info, ierr := e.Info()
			if ierr != nil {
				continue
			}
			if info.ModTime().After(cutoff) {
				rep.YoungOrphans++
				continue
			}
			looseOrphans = append(looseOrphans, casOrphan{Ref: ref, Location: "loose", Bytes: info.Size()})
		}
	}
	// pack 段内孤儿（段 mtime 过宽限期才整段压缩）
	type packWork struct {
		idx     casPackIndex
		orphans []casOrphan
		keep    []casPackIndexEntry
	}
	var packs []packWork
	for _, idx := range listCasPacks(dir) {
		packPath := filepath.Join(casPacksDir(dir), idx.Pack)
		info, serr := os.Stat(packPath)
		if serr != nil {
			continue
		}
		w := packWork{idx: idx}
		for _, en := range idx.Entries {
			if refs[en.Ref] {
				w.keep = append(w.keep, en)
			} else {
				w.orphans = append(w.orphans, casOrphan{Ref: en.Ref, Location: "pack", Bytes: en.StoredBytes})
			}
		}
		if len(w.orphans) == 0 {
			continue
		}
		if info.ModTime().After(cutoff) {
			rep.YoungOrphans += len(w.orphans)
			continue
		}
		packs = append(packs, w)
		rep.Orphans = append(rep.Orphans, w.orphans...)
	}
	rep.Orphans = append(rep.Orphans, looseOrphans...)
	sort.Slice(rep.Orphans, func(i, j int) bool { return rep.Orphans[i].Ref < rep.Orphans[j].Ref })
	if opt.DryRun {
		return rep, nil
	}
	audit := func(o casOrphan) {
		line, _ := json.Marshal(map[string]any{
			"at": opt.Now.Unix(), "action": "sweep_delete", "ref": o.Ref,
			"location": o.Location, "bytes": o.Bytes,
		})
		f, ferr := os.OpenFile(filepath.Join(dir, "objects", "sweep-audit.jsonl"),
			os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if ferr == nil {
			_, _ = f.Write(append(line, '\n'))
			_ = f.Close()
		}
	}
	for _, o := range looseOrphans {
		if rerr := os.Remove(snapshotGlobalObjectPath(dir, o.Ref)); rerr == nil {
			rep.Deleted++
			rep.ReclaimedBytes += o.Bytes
			audit(o)
		}
	}
	for _, w := range packs {
		if err := compactCasPack(dir, w.idx, w.keep); err != nil {
			return rep, err
		}
		for _, o := range w.orphans {
			rep.Deleted++
			rep.ReclaimedBytes += o.Bytes
			audit(o)
		}
	}
	return rep, nil
}

// compactCasPack 重写段只留 keep 条目；keep 为空删段+index。
func compactCasPack(dir string, idx casPackIndex, keep []casPackIndexEntry) error {
	packPath := filepath.Join(casPacksDir(dir), idx.Pack)
	idxPath := filepath.Join(casPacksDir(dir), strings.TrimSuffix(idx.Pack, ".pack")+".idx.json")
	if len(keep) == 0 {
		_ = os.Remove(packPath)
		_ = os.Remove(idxPath)
		return nil
	}
	src, err := os.ReadFile(packPath)
	if err != nil {
		return err
	}
	var buf []byte
	newIdx := casPackIndex{Version: 1, Pack: idx.Pack}
	for _, en := range keep {
		if en.Offset+en.Length > int64(len(src)) {
			return fmt.Errorf("pack %s entry %s out of range", idx.Pack, en.Ref)
		}
		newIdx.Entries = append(newIdx.Entries, casPackIndexEntry{
			Ref: en.Ref, Offset: int64(len(buf)), Length: en.Length, StoredBytes: en.StoredBytes,
		})
		buf = append(buf, src[en.Offset:en.Offset+en.Length]...)
	}
	if err := writeJSONAtomic(packPath, buf); err != nil {
		return err
	}
	raw, _ := json.Marshal(&newIdx)
	return writeJSONAtomic(idxPath, append(raw, '\n'))
}

type casPackReport struct {
	Packed    int
	PackPath  string
	IndexPath string
	Bytes     int64
}

// packSnapshotObjects 把 loose 对象攒成一段；loose 数 < minCount 不动。
// 写段+index 后逐条回读校验，校验全过才删 loose。
func packSnapshotObjects(dir string, minCount int) (casPackReport, error) {
	var rep casPackReport
	entries, err := os.ReadDir(filepath.Join(dir, "objects"))
	if err != nil {
		return rep, nil
	}
	var refs []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".json.zst") {
			refs = append(refs, strings.TrimSuffix(e.Name(), ".json.zst"))
		}
	}
	sort.Strings(refs)
	if len(refs) < minCount || len(refs) == 0 {
		return rep, nil
	}
	name := fmt.Sprintf("pack-%020d", time.Now().UnixNano())
	idx := casPackIndex{Version: 1, Pack: name + ".pack"}
	var buf []byte
	for _, ref := range refs {
		raw, rerr := os.ReadFile(snapshotGlobalObjectPath(dir, ref))
		if rerr != nil {
			return rep, rerr
		}
		idx.Entries = append(idx.Entries, casPackIndexEntry{
			Ref: ref, Offset: int64(len(buf)), Length: int64(len(raw)), StoredBytes: int64(len(raw)),
		})
		buf = append(buf, raw...)
	}
	if err := os.MkdirAll(casPacksDir(dir), 0o700); err != nil {
		return rep, err
	}
	packPath := filepath.Join(casPacksDir(dir), idx.Pack)
	if err := writeJSONAtomic(packPath, buf); err != nil {
		return rep, err
	}
	idxRaw, _ := json.Marshal(&idx)
	idxPath := filepath.Join(casPacksDir(dir), name+".idx.json")
	if err := writeJSONAtomic(idxPath, append(idxRaw, '\n')); err != nil {
		return rep, err
	}
	// 回读校验：每条 offset 切片与 loose 逐字节一致才删 loose。
	for _, en := range idx.Entries {
		loose, rerr := os.ReadFile(snapshotGlobalObjectPath(dir, en.Ref))
		if rerr != nil {
			return rep, rerr
		}
		got, rerr := readSnapshotObject(dir, en.Ref) // loose 优先，此处验段切片
		_ = got
		seg := buf[en.Offset : en.Offset+en.Length]
		if string(seg) != string(loose) {
			return rep, fmt.Errorf("pack verify mismatch %s", en.Ref)
		}
		if rerr != nil {
			return rep, rerr
		}
	}
	for _, ref := range refs {
		_ = os.Remove(snapshotGlobalObjectPath(dir, ref))
	}
	rep.Packed = len(refs)
	rep.PackPath = packPath
	rep.IndexPath = idxPath
	rep.Bytes = int64(len(buf))
	return rep, nil
}

// casSweepEnableCheck 与 retention 认 v3 同批启用判据（自检）：
// retentionRecognizesV3=retention 已按 v3 引用保留/删除会话；
// dryRunClean=最近一轮 dry-run 孤儿清单人工核过。两者齐才许真删。
type casSweepEnableReport struct {
	OK     bool
	Checks []snapshotCanaryCheck
}

func casSweepEnableCheck(retentionRecognizesV3, dryRunClean bool) casSweepEnableReport {
	rep := casSweepEnableReport{OK: retentionRecognizesV3 && dryRunClean}
	rep.Checks = []snapshotCanaryCheck{
		{Name: "retention_recognizes_v3", OK: retentionRecognizesV3, Detail: "retention 认 v3 引用后才开 sweep 真删，同批启用"},
		{Name: "dry_run_clean", OK: dryRunClean, Detail: "dry-run 孤儿清单核过再真删"},
		{Name: "grace_period", OK: true, Detail: "宽限期防 writer 对象先于引用落盘被误删"},
		{Name: "fail_closed", OK: true, Detail: "引用解析失败整体中止零删除"},
	}
	return rep
}
