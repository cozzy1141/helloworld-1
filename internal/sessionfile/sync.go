package sessionfile

// 本文件实现「控制面会话仓」的增量拉取：
//
//   - 远端 pi 会话文件是 append-only 的 JSONL，一次同步只需要传 offset 之后
//     新增的字节（client.GetFileFrom / /v1/fs/file?offset=N）；
//   - 合并结论复用 cursor.go 的 MergeJSONL（前缀关系、真分叉、session id
//     冲突），因此不会出现「两边都在写」时把一份会话覆盖成另一份；
//   - header 的 cwd 在控制面与执行端不同（同一个会话在两个路径下跑过），
//     写回本地前统一改写成控制面 cwd（RewriteHeaderCwd），内容行原样保留。
//
// 网络由调用方注入（RemoteReader），本文件只做纯逻辑 + 本地落盘，便于单测。

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/stickland1101/bridge/internal/blobcaswire"
	"github.com/stickland1101/bridge/internal/transcriptz"
)

// DefaultFullPullInterval 是不支持 offset 的旧执行端全量 fallback 的默认
// 降频间隔。来源：2026-12-24 流量去重（relay payload 构成调查）——20s
// 同步周期下每轮 ReadAll 整份 JSONL（且 client 侧经父目录 tar，实际更大），
// MB 级转录即数 MiB/min 纯重复。5min 把该面压到 1/15，代价是旧执行端
// 转录副本最长滞后 5min；env BRIDGE_TRANSCRIPT_FULL_PULL_INTERVAL 可调
// （0=关降频逃生），复审触发：旧执行端全部升级到 /v1/fs/file 后删除本路径。
const DefaultFullPullInterval = 5 * time.Minute

// RemoteReader 是增量拉取远端会话文件所需的最小接口。
//
// client.Client 的 GetFileFrom/GetFile 已满足该形状（supported=false 表示
// 执行端没有 /v1/fs/file 端点，只能整文件拉）。
type RemoteReader interface {
	ReadFrom(ctx context.Context, path string, off int64) (data []byte, supported bool, err error)
	ReadAll(ctx context.Context, path string) (data []byte, err error)
}

// SizedRemoteReader 是可选扩展：增量读同时回报远端总大小（服务端
// X-Bridge-File-Size），供轮转检测（size < offset）与 would-save 计量。
// size=-1 表示未知。未实现此接口的 RemoteReader 计量字段保持未知/零，
// 不冒充增量收益。
type SizedRemoteReader interface {
	ReadFromSized(ctx context.Context, path string, off int64) (data []byte, size int64, supported bool, err error)
}

// PullResult 是一次增量同步的结论（供日志/任务记录使用）。
type PullResult struct {
	Action   MergeAction // 本次合并结论（no_new 时为空）
	Lines    int         // 合并后本地的总行数
	NewBytes int         // 本次新增内容字节数（fallback 全量时只计尾部新增）
	Wrote    bool        // 是否写回本地会话仓
	Offset   int64       // 同步后远端偏移（下一轮从这里继续）
	Cursor   Cursor      // 同步后的远端内容指纹

	// 以下为全量 fallback 机器行字段（supported 增量路径全零值）：
	Fallback        bool   // 本轮走不支持 offset 的全量 fallback
	FallbackSkipped bool   // 降频窗口内跳过全量拉（零传输）
	FallbackSkips   int    // 本窗口内累计跳过轮数（全量拉时带出后清零）
	FullBytes       int    // 本轮全量拉实际传输字节（跳过/增量为 0）
	FallbackHash    string // 最近一次全量内容的 cursor hash
	// 增量计量（IncrementalMode shadow/on 时填充；off 时零值）。
	TransferredBytes int   // 本次实际传输字节（含全量回退/轮转重拉）
	RemoteSize       int64 // 远端总大小，-1=未知
	SavedBytes       int64 // 相对全量拉取省下的字节（全量回退/未知时 0）
	FallbackFull     bool  // 对端不支持 offset 端点，本次整份拉取
	Rotated          bool  // 远端变短/轮转，本次回退全量（shadow 只标记不回退）
	CursorRestored   bool  // 本次从落盘游标恢复 offset（免重启全量重拉）
}

// Puller 是单个会话文件的增量同步游标。
//
// 同一个 Puller 跨周期复用：offset 只在完整行边界推进，remote 保留已拉取的
// 远端内容用于 MergeJSONL；Reset 后从 0 重新拉（远端文件被重写/会话切换）。
// 并发调用由调用方串行化（acp-remote 的 sync worker 持有互斥）。
type Puller struct {
	// LocalPath 是控制面会话仓里的目标文件。
	LocalPath string
	// LocalCwd 是写回本地时 header 应该写的控制面 cwd。
	LocalCwd string
	// MaxBytes 限制单次增量拉取的字节数（0=64MB，防异常文件吃满内存）。
	MaxBytes int64

	// Zstd 启用 append-only zstd 转录日志（默认路径 LocalPath+".zst"）。
	// 该模式以压缩日志为权威副本：offset 增量只追加，不重写、不滚动校验。
	Zstd bool
	// ZstdPath 覆盖压缩日志路径（默认 LocalPath+".zst"）。
	ZstdPath string
	// Truncate 可选：落盘前截断超阈值 tool 输出并去重。
	Truncate *transcriptz.TruncateConfig
	// KeepPlaintext 在 Zstd 模式下把解压后的可读视图写回 LocalPath，
	// 兼容仍直接读明文文件的消费者（默认 false，即压缩日志为唯一副本）。
	KeepPlaintext bool
	// BlobCAS 可选：转录大字段抽 CAS（BRIDGE_BLOB_CAS 门控，默认 nil=关）。
	// 写端 append 前 Extract，读端（明文视图/续写恢复/ForPush）Expand；
	// p.remote 始终保留未抽取原文，offset 语义不变。
	BlobCAS *blobcaswire.Wire

	// FullPullInterval 限制不支持 offset 时全量 fallback 的频率：
	// 0=DefaultFullPullInterval，<0=不降频（逃生开关）。
	FullPullInterval time.Duration
	// Now 可注入时钟（测试）；nil=time.Now。
	Now func() time.Time

	// IncrementalMode 控制明文模式的游标持久化/轮转回退/计量：
	// ""/"off"=旧行为（offset 只在内存，重启全量重拉）；
	// "shadow"=只计量 would-save 与轮转标记，拉取行为不变；
	// "on"=游标落盘（LocalPath+".cursor.json"）+ 轮转回退全量。
	// Zstd 模式已有 .source 持久化，本开关只加计量。
	IncrementalMode string
	// CursorPath 覆盖游标文件路径（默认 LocalPath+".cursor.json"）。
	CursorPath string

	cursorLoaded bool

	off    int64
	remote []byte

	lastFullAt    time.Time
	lastFullHash  string
	fallbackSkips int

	store       *transcriptz.Log
	proc        *transcriptz.Processor
	storedLines int64
}

// sourceState ties the compressed log to the remote offset it represents, so
// a restarted Puller resumes at the right offset instead of re-appending the
// whole transcript.
type sourceState struct {
	RemoteOffset int64  `json:"remote_offset"`
	RemoteBytes  int    `json:"remote_bytes"`
	StoredOffset int64  `json:"stored_offset"`
	Cursor       string `json:"cursor"`
}

func (p *Puller) zstdPath() string {
	if p.ZstdPath != "" {
		return p.ZstdPath
	}
	return p.LocalPath + ".zst"
}

func (p *Puller) sourcePath() string { return p.zstdPath() + ".source" }

func (p *Puller) ensureStore() error {
	if !p.Zstd || p.store != nil {
		return nil
	}
	l, err := transcriptz.Open(p.zstdPath())
	if err != nil {
		return err
	}
	p.store = l
	if p.Truncate != nil {
		proc, err := transcriptz.NewProcessor(*p.Truncate)
		if err != nil {
			return err
		}
		p.proc = proc
	}
	content, err := l.ReadFrom(0, 0)
	if err != nil {
		return err
	}
	p.storedLines = int64(LineCount(content))
	if content, err = p.expandStored(content); err != nil {
		return err
	}
	if l.Offset() > 0 && len(p.remote) == 0 {
		src, ok := p.readSource()
		if !ok {
			return fmt.Errorf("sessionfile: 压缩转录已存在但缺少 %s，拒绝续写", p.sourcePath())
		}
		p.off = src.RemoteOffset
		p.remote = content
	}
	return nil
}

func (p *Puller) readSource() (sourceState, bool) {
	b, err := os.ReadFile(p.sourcePath())
	if err != nil {
		return sourceState{}, false
	}
	var s sourceState
	if json.Unmarshal(b, &s) != nil || s.RemoteOffset < 0 {
		return sourceState{}, false
	}
	return s, true
}

func (p *Puller) writeSource() error {
	b, err := json.Marshal(sourceState{
		RemoteOffset: p.off,
		RemoteBytes:  len(p.remote),
		StoredOffset: p.store.Offset(),
		Cursor:       ComputeCursor(p.remote).Hash,
	})
	if err != nil {
		return err
	}
	b = append(b, '\n')
	tmp, err := os.CreateTemp(filepath.Dir(p.sourcePath()), ".source-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(b); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, p.sourcePath())
}

// TruncateStats returns the cumulative truncation/dedup counters of this
// Puller (zero when Truncate is not configured). Callers must serialize with
// Pull (the Puller contract).
func (p *Puller) TruncateStats() transcriptz.TruncateStats {
	if p.proc == nil {
		return transcriptz.TruncateStats{}
	}
	return p.proc.Stats()
}

// Close releases the compressed log. It is safe to call more than once.
func (p *Puller) Close() error {
	if p.proc != nil {
		p.proc.Close()
		p.proc = nil
	}
	if p.store != nil {
		err := p.store.Close()
		p.store = nil
		return err
	}
	return nil
}

// Reset 清空游标，下一轮从头拉取。
func (p *Puller) Reset() {
	p.off = 0
	p.remote = nil
	// 换租约/新文件：fallback 降频与 hash 一并清，下一轮立即允许全量拉。
	p.lastFullAt = time.Time{}
	p.lastFullHash = ""
	p.fallbackSkips = 0
}

func (p *Puller) now() time.Time {
	if p.Now != nil {
		return p.Now()
	}
	return time.Now()
}

func (p *Puller) fullPullInterval() time.Duration {
	if p.FullPullInterval == 0 {
		return DefaultFullPullInterval
	}
	return p.FullPullInterval
}

// Offset 返回当前远端偏移（已同步到的字节数）。
func (p *Puller) Offset() int64 { return p.off }

// RemoteContent 返回已拉取的远端内容副本（只读语义：返回拷贝）。
func (p *Puller) RemoteContent() []byte {
	out := make([]byte, len(p.remote))
	copy(out, p.remote)
	return out
}

func (p *Puller) maxBytes() int64 {
	if p.MaxBytes > 0 {
		return p.MaxBytes
	}
	return 64 << 20
}

// Pull 从远端拉一次增量并合并进本地会话仓。
//
// 没有新内容时返回 Action=""、Wrote=false、err=nil（正常空转，调用方不该
// 把它当失败）。远端文件尚不存在时同样按空转处理：pi 建会话之前没有文件，
// 首个周期落空是常态。
func (p *Puller) Pull(ctx context.Context, rr RemoteReader, remotePath string) (PullResult, error) {
	if p.LocalPath == "" {
		return PullResult{}, fmt.Errorf("sessionfile: 空的本地会话路径")
	}
	if remotePath == "" {
		return PullResult{}, fmt.Errorf("sessionfile: 空的远端会话路径")
	}
	res := PullResult{Offset: p.off, RemoteSize: -1}
	if err := p.ensureStore(); err != nil {
		return res, err
	}
	if p.incrementalOn() && !p.Zstd {
		res.CursorRestored = p.restoreCursor(remotePath)
	}

	chunk, err := p.readNew(ctx, rr, remotePath, &res)
	if err != nil {
		return res, err
	}
	p.meter(&res, len(chunk))
	if len(chunk) == 0 {
		p.persistCursor(remotePath)
		if p.Zstd {
			res.Lines = int(p.storedLines)
			res.Offset = p.off
			res.Cursor = ComputeCursor(p.remote)
			return res, nil
		}
		// 没有新增。本地文件缺失时（例如控制面刚重启）仍要写一份。
		local, lerr := os.ReadFile(p.LocalPath)
		if lerr == nil && len(local) > 0 {
			res.Lines = LineCount(local)
			res.Offset = p.off
			res.Cursor = ComputeCursor(p.remote)
			return res, nil
		}
		if len(p.remote) == 0 {
			return res, nil
		}
		return p.merge(local, res)
	}

	// 只消费到最后一个完整行：pi 正在写的半行留到下一轮，避免把残行写进
	// 控制面会话仓（pi 遇到不完整的 JSONL 行会判会话文件损坏）。
	if n := bytes.LastIndexByte(chunk, '\n'); n >= 0 {
		chunk = chunk[:n+1]
	} else {
		return res, nil
	}
	if int64(len(p.remote))+int64(len(chunk)) > p.maxBytes() {
		return res, fmt.Errorf("sessionfile: 会话文件超过增量上限 %d 字节", p.maxBytes())
	}
	oldOff, oldLen := p.off, len(p.remote)
	p.remote = append(p.remote, chunk...)
	p.off += int64(len(chunk))
	res.NewBytes = len(chunk)
	res.Offset = p.off

	if p.Zstd {
		if err := p.appendStore(chunk); err != nil {
			p.off, p.remote = oldOff, p.remote[:oldLen]
			return res, err
		}
		if p.KeepPlaintext {
			content, err := p.store.ReadFrom(0, 0)
			if err != nil {
				return res, err
			}
			if content, err = p.expandStored(content); err != nil {
				return res, err
			}
			if rewritten, ok := RewriteHeaderCwd(content, p.LocalCwd); ok {
				content = rewritten
			}
			if fixed, _, ok := Sanitize(content); ok {
				content = fixed
			}
			if err := WriteLocal(p.LocalPath, content); err != nil {
				return res, err
			}
			res.Wrote = true
		}
		res.Action = MergeRemoteNewer
		res.Lines = int(p.storedLines)
		res.Cursor = ComputeCursor(p.remote)
		return res, nil
	}

	local, lerr := os.ReadFile(p.LocalPath)
	if lerr != nil {
		local = nil // 本地还没有副本（或读失败）：按空内容合并，远端整份写入
	}
	out, merr := p.merge(local, res)
	if merr == nil {
		p.persistCursor(remotePath)
	}
	return out, merr
}

// appendStore compresses and appends exactly this remote chunk. It is the
// only write path in Zstd mode: no seek, no rewrite and no rolling checksum.
func (p *Puller) appendStore(chunk []byte) error {
	if p.off == int64(len(chunk)) && p.store.Offset() > 0 {
		return fmt.Errorf("sessionfile: 压缩转录已存在，Reset 会破坏 append-only；请换用新的 ZstdPath")
	}
	stored := chunk
	if p.proc != nil {
		var err error
		stored, err = p.proc.Process(chunk)
		if err != nil {
			return err
		}
	}
	if p.BlobCAS != nil {
		var err error
		stored, err = p.BlobCAS.ExtractTranscript(stored)
		if err != nil {
			return err
		}
	}
	if err := p.store.Append(stored); err != nil {
		return err
	}
	p.storedLines += int64(LineCount(stored))
	return p.writeSource()
}

func (p *Puller) incrementalOn() bool { return p.IncrementalMode == "on" }
func (p *Puller) incrementalMeter() bool {
	return p.IncrementalMode == "on" || p.IncrementalMode == "shadow"
}

func (p *Puller) cursorPath() string {
	if p.CursorPath != "" {
		return p.CursorPath
	}
	return p.LocalPath + ".cursor.json"
}

type cursorState struct {
	RemoteOffset int64  `json:"remote_offset"`
	RemotePath   string `json:"remote_path"`
	LocalHash    string `json:"local_hash"`
}

// restoreCursor 从落盘游标恢复 offset：本地文件 hash 与保存时一致才恢复，
// 否则（本地被改/文件换了）不恢复、走全量。remote 以本地内容播种
// （header 已规范化进 hash，cwd 差异不影响判定）。
func (p *Puller) restoreCursor(remotePath string) bool {
	if p.cursorLoaded {
		return false
	}
	p.cursorLoaded = true
	if p.off != 0 || len(p.remote) != 0 {
		return false
	}
	b, err := os.ReadFile(p.cursorPath())
	if err != nil {
		return false
	}
	var cs cursorState
	if json.Unmarshal(b, &cs) != nil || cs.RemoteOffset <= 0 || cs.RemotePath != remotePath {
		return false
	}
	local, err := os.ReadFile(p.LocalPath)
	if err != nil || len(local) == 0 || ComputeCursor(local).Hash != cs.LocalHash {
		return false
	}
	p.off = cs.RemoteOffset
	p.remote = local
	return true
}

// persistCursor 在 on 模式下把游标落盘（明文模式；zstd 已有 .source）。
// 失败静默：游标只是免重拉优化，写失败下轮全量即可，不许拖死同步。
func (p *Puller) persistCursor(remotePath string) {
	if !p.incrementalOn() || p.Zstd || p.off <= 0 {
		return
	}
	local, err := os.ReadFile(p.LocalPath)
	if err != nil || len(local) == 0 {
		return
	}
	b, err := json.Marshal(cursorState{
		RemoteOffset: p.off,
		RemotePath:   remotePath,
		LocalHash:    ComputeCursor(local).Hash,
	})
	if err != nil {
		return
	}
	tmp, err := os.CreateTemp(filepath.Dir(p.cursorPath()), ".cursor-*")
	if err != nil {
		return
	}
	name := tmp.Name()
	defer os.Remove(name)
	if tmp.Chmod(0o600) != nil {
		tmp.Close()
		return
	}
	if _, err := tmp.Write(append(b, '\n')); err != nil {
		tmp.Close()
		return
	}
	if tmp.Close() != nil {
		return
	}
	_ = os.Rename(name, p.cursorPath())
}

// meter 填充增量计量。SavedBytes 只在真增量（非全量回退）且远端大小
// 已知时非零；未知不冒充收益。
func (p *Puller) meter(res *PullResult, chunkLen int) {
	if !p.incrementalMeter() {
		return
	}
	res.TransferredBytes = chunkLen
	if res.FallbackFull {
		res.SavedBytes = 0
		return
	}
	if res.RemoteSize >= 0 {
		if saved := res.RemoteSize - int64(chunkLen); saved > 0 {
			res.SavedBytes = saved
		}
	}
}

// readNew 取本轮新增字节。增量端点可用时只传 offset 后尾部；不支持
// offset 的旧执行端禁止每周期全量 fallback：降频窗口内零传输跳过，
// 窗口后全量拉一次但只把新增尾部作为 chunk（hash 未变零新增，内容
// 分叉才整份替换游标）。机器行字段写入 res 供调用方落日志。
func (p *Puller) readNew(ctx context.Context, rr RemoteReader, remotePath string, res *PullResult) ([]byte, error) {
	if rr == nil {
		return nil, fmt.Errorf("sessionfile: nil RemoteReader")
	}
	readFrom := func(off int64) ([]byte, int64, bool, error) {
		if sr, ok := rr.(SizedRemoteReader); ok {
			return sr.ReadFromSized(ctx, remotePath, off)
		}
		data, supported, err := rr.ReadFrom(ctx, remotePath, off)
		return data, -1, supported, err
	}
	data, size, supported, err := readFrom(p.off)
	if err != nil {
		return nil, err
	}
	if supported {
		res.RemoteSize = size
		// 轮转/截断：远端比游标还短，offset 之后已不是同一份文件。
		if size >= 0 && size < p.off {
			res.Rotated = true
			if p.incrementalOn() {
				p.off = 0
				p.remote = nil
				data, size, supported, err = readFrom(0)
				if err != nil {
					return nil, err
				}
				if supported {
					res.RemoteSize = size
					return data, nil
				}
			} else {
				// shadow/off：只标记，行为不变。
				return data, nil
			}
		} else {
			return data, nil
		}
	}
	res.Fallback = true
	res.FallbackFull = true
	now := p.now()
	if iv := p.fullPullInterval(); iv > 0 && !p.lastFullAt.IsZero() && now.Sub(p.lastFullAt) < iv {
		p.fallbackSkips++
		res.FallbackSkipped = true
		res.FallbackSkips = p.fallbackSkips
		res.FallbackHash = p.lastFullHash
		return nil, nil
	}
	// 旧执行端没有单文件端点：整份拉，游标归零后按整份内容继续增量。
	all, rerr := rr.ReadAll(ctx, remotePath)
	if rerr != nil {
		return nil, rerr
	}
	p.lastFullAt = now
	res.RemoteSize = int64(len(all))
	hash := ComputeCursor(all).Hash
	res.FullBytes = len(all)
	res.FallbackHash = hash
	res.FallbackSkips = p.fallbackSkips
	p.fallbackSkips = 0
	if hash == p.lastFullHash && len(all) == len(p.remote) {
		return nil, nil // 内容未变：零新增、不重写
	}
	p.lastFullHash = hash
	if len(p.remote) > 0 && bytes.HasPrefix(all, p.remote) {
		return all[len(p.remote):], nil // 只消费新增尾部，游标不归零
	}
	// 首拉或内容分叉/回缩：整份作为 chunk，游标归零后由 Pull 推进。
	p.off = 0
	p.remote = nil
	return all, nil
}

func (p *Puller) merge(local []byte, res PullResult) (PullResult, error) {
	m := MergeJSONL(local, p.remote)
	res.Action = m.Action
	res.Lines = m.Lines
	res.Cursor = ComputeCursor(p.remote)
	res.Offset = p.off
	switch m.Action {
	case MergeEqual, MergeLocalNewer:
		// 本地已是远端前缀或两者一致：不需要写。
		return res, nil
	case MergeRemoteNewer, MergeDiverged:
		payload := m.Merged
		if rewritten, ok := RewriteHeaderCwd(payload, p.LocalCwd); ok {
			payload = rewritten
		}
		if _, repaired, ok := Sanitize(payload); !ok {
			return res, fmt.Errorf("sessionfile: 拉回的会话内容不可用（%d 字节）", len(payload))
		} else if repaired {
			fixed, _, _ := Sanitize(payload)
			payload = fixed
		}
		if err := WriteLocal(p.LocalPath, payload); err != nil {
			return res, err
		}
		res.Wrote = true
		return res, nil
	case MergeConflict:
		return res, nil
	}
	return res, nil
}

// ForPush 返回可写回远端的内容（迁移时用），remoteCwd 是目标执行端的 cwd。
//
// 优先用本地会话仓（它包含控制面侧的全部已知行；本地不存在时用已拉取的
// 远端内容）。内容先过 Sanitize：pi 收到非法 JSONL 会直接 code=1 退出，
// 迁移反而会把会话判死。
func (p *Puller) ForPush(remoteCwd string) ([]byte, bool) {
	payload := p.RemoteContent()
	if local, err := os.ReadFile(p.LocalPath); err == nil && len(local) > 0 {
		payload = local
	} else if p.Zstd {
		if _, err := os.Stat(p.zstdPath()); err == nil {
			if l, err := transcriptz.Open(p.zstdPath()); err == nil {
				if data, err := l.ReadFrom(0, 0); err == nil {
					if expanded, xerr := p.expandStored(data); xerr == nil {
						payload = expanded
					}
				}
				l.Close()
			}
		}
	}
	if len(payload) == 0 {
		return nil, false
	}
	fixed, _, ok := Sanitize(payload)
	if !ok {
		return nil, false
	}
	if rewritten, ok := RewriteHeaderCwd(fixed, remoteCwd); ok {
		fixed = rewritten
	}
	return fixed, true
}

// expandStored 是转录读端 Expand 钩子：先（调用方已）解 zstd，再展开
// $blob 标记。BlobCAS nil（默认关）时原样返回，旧内联行恒兼容。
func (p *Puller) expandStored(data []byte) ([]byte, error) {
	if p.BlobCAS == nil {
		return data, nil
	}
	return p.BlobCAS.ExpandTranscript(data)
}

// BlobCASStats 返回 blob-cas 接线计数（未配置时零值 mode=off）。
func (p *Puller) BlobCASStats() blobcaswire.Stats {
	if p.BlobCAS == nil {
		return blobcaswire.Stats{Mode: "off"}
	}
	return p.BlobCAS.Stats()
}
