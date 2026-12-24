package transcriptz

// read.go 是 acp-transcripts 落盘 zstd 化（storage 结构性修复 8582）的
// 写端 frame 追加 + 全部读端双读兼容层。
//
// 落盘格式：<id>.jsonl.zst = 标准 zstd 多 frame 追加写，每批 Append 一个
// 独立 frame 并 Sync 后返回。选标准帧而非 BRTZ1 私有帧：codeg/keeper 等
// 仓外读端可用任何 zstd 库流式解压；BRTZ1（sessionfile 同步路）仍被
// 本层嗅探兼容读。frame 追加使文件 size/mtime 随每批写入增长，
// 既有 bytes 增长 + mtime 新鲜 + 尾事件判活语义不被压缩破坏——
// 前提是写端按批 flush 成 frame，禁止攒大缓冲再写。
//
// 双读优先级（Resolve/ReadAll/OpenTranscript 以 <id>.jsonl 基名调用时）：
// .jsonl.zst（活跃新格式）> .jsonl（存量明文）> .jsonl.gz（已结算归档）。
// 两者并存只发生在写端切换窗口，zst 为新写端故优先；归档永不判活
// 的契约由 ParseName 的 active=false 表达，调用方不得把 .gz 当活会话。

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"
)

// Format 是转录落盘格式。
type Format int

const (
	FormatPlain Format = iota // .jsonl 明文
	FormatZstd                // .jsonl.zst 标准 zstd 多 frame
	FormatGzip                // .jsonl.gz 已结算归档
	FormatBRTZ                // BRTZ1 私有帧（sessionfile 同步路，兼容读）
)

func (f Format) String() string {
	switch f {
	case FormatZstd:
		return "zstd"
	case FormatGzip:
		return "gzip"
	case FormatBRTZ:
		return "brtz"
	default:
		return "plain"
	}
}

// Compressed 报告该格式是否经压缩读取（收据 Compressed 字段口径）。
func (f Format) Compressed() bool { return f != FormatPlain }

// ParseName 解析转录文件名：返回 session id、格式、是否活跃格式。
// .jsonl.gz 是已结算归档，active=false，永不判活。
func ParseName(name string) (id string, format Format, active bool, ok bool) {
	base := filepath.Base(name)
	switch {
	case strings.HasSuffix(base, ".jsonl.zst"):
		id = strings.TrimSuffix(base, ".jsonl.zst")
		format, active = FormatZstd, true
	case strings.HasSuffix(base, ".jsonl.gz"):
		id = strings.TrimSuffix(base, ".jsonl.gz")
		format, active = FormatGzip, false
	case strings.HasSuffix(base, ".jsonl"):
		id = strings.TrimSuffix(base, ".jsonl")
		format, active = FormatPlain, true
	default:
		return "", FormatPlain, false, false
	}
	if id == "" {
		return "", FormatPlain, false, false
	}
	return id, format, active, true
}

// candidatePaths 给出 path 的双读候选（存在性未查）。
// path 以 .zst/.gz 结尾时只认自身；.jsonl 基名按 zst>明文>gz 展开。
func candidatePaths(path string) []string {
	if strings.HasSuffix(path, ".zst") || strings.HasSuffix(path, ".gz") {
		return []string{path}
	}
	return []string{path + ".zst", path, path + ".gz"}
}

// Resolve 返回 path（通常 <id>.jsonl 基名）实际存在的转录文件，
// 无一存在返回 ""。
func Resolve(path string) string {
	for _, c := range candidatePaths(path) {
		if st, err := os.Stat(c); err == nil && st.Mode().IsRegular() {
			return c
		}
	}
	return ""
}

type closeFunc func()

func (c closeFunc) Close() error { c(); return nil }

type readCloser struct {
	io.Reader
	closers []io.Closer
}

func (r *readCloser) Close() error {
	var first error
	for _, c := range r.closers {
		if err := c.Close(); err != nil && first == nil {
			first = err
		}
	}
	return first
}

// OpenTranscript 打开转录内容流（解压后明文字节）。path 可为
// <id>.jsonl 基名（双读展开）或具体 .jsonl/.jsonl.zst/.jsonl.gz。
// 严格模式：zstd 尾 frame 撕裂会在 Read 时报错；活跃文件并发读
// 请用 ReadAllTolerant/TailBytes。都不存在返回 os.ErrNotExist。
func OpenTranscript(path string) (io.ReadCloser, Format, error) {
	resolved := Resolve(path)
	if resolved == "" {
		return nil, FormatPlain, os.ErrNotExist
	}
	f, err := os.Open(resolved)
	if err != nil {
		return nil, FormatPlain, err
	}
	br := bufio.NewReader(f)
	switch {
	case strings.HasSuffix(resolved, ".gz"):
		zr, err := gzip.NewReader(br)
		if err != nil {
			f.Close()
			return nil, FormatPlain, err
		}
		return &readCloser{Reader: zr, closers: []io.Closer{f}}, FormatGzip, nil
	case strings.HasSuffix(resolved, ".zst"):
		head, _ := br.Peek(len(magic))
		if bytes.Equal(head, magic) {
			raw, err := decodeBRTZ(br)
			f.Close()
			if err != nil {
				return nil, FormatPlain, err
			}
			return io.NopCloser(bytes.NewReader(raw)), FormatBRTZ, nil
		}
		dec, err := zstd.NewReader(br, zstd.WithDecoderConcurrency(1))
		if err != nil {
			f.Close()
			return nil, FormatPlain, err
		}
		return &readCloser{Reader: dec, closers: []io.Closer{closeFunc(dec.Close), f}}, FormatZstd, nil
	default:
		return &readCloser{Reader: br, closers: []io.Closer{f}}, FormatPlain, nil
	}
}

// decodeBRTZ 解 BRTZ1 帧链：hash 链断裂是真损坏报错，尾部撕裂
// （短读）按未完成 append 处理，返回完整帧前缀（与 Log.Open 一致）。
func decodeBRTZ(r io.Reader) ([]byte, error) {
	dec, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
	if err != nil {
		return nil, err
	}
	defer dec.Close()
	gotMagic := make([]byte, len(magic))
	if _, err := io.ReadFull(r, gotMagic); err != nil {
		return nil, nil // 空/撕裂头：无完整帧
	}
	if !bytes.Equal(gotMagic, magic) {
		return nil, fmt.Errorf("transcriptz: bad magic")
	}
	var out bytes.Buffer
	prev := ""
	for {
		var lenBuf [4]byte
		if _, err := io.ReadFull(r, lenBuf[:]); err != nil {
			break
		}
		hlen := int(binary.LittleEndian.Uint32(lenBuf[:]))
		if hlen <= 0 || hlen > 1<<20 {
			break
		}
		hbuf := make([]byte, hlen)
		if _, err := io.ReadFull(r, hbuf); err != nil {
			break
		}
		var h frameHeader
		if err := json.Unmarshal(hbuf, &h); err != nil {
			break
		}
		if h.V != formatVersion || h.Raw <= 0 || h.Zst <= 0 {
			break
		}
		payload := make([]byte, h.Zst)
		if _, err := io.ReadFull(r, payload); err != nil {
			break
		}
		if h.Prev != prev {
			return nil, fmt.Errorf("transcriptz: hash chain broken at seq=%d", h.Seq)
		}
		raw, err := dec.DecodeAll(payload, nil)
		if err != nil {
			return nil, fmt.Errorf("transcriptz: frame %d decompress: %w", h.Seq, err)
		}
		rs := sha256.Sum256(raw)
		if len(raw) != h.Raw || hex.EncodeToString(rs[:]) != h.RawSHA {
			return nil, fmt.Errorf("transcriptz: frame %d raw hash/length mismatch", h.Seq)
		}
		out.Write(raw)
		prev = frameHash(hbuf, payload)
	}
	return out.Bytes(), nil
}

// ReadAll 严格读全部解压字节（收据/结算口径：损坏要报错）。
func ReadAll(path string) ([]byte, Format, error) {
	rc, format, err := OpenTranscript(path)
	if err != nil {
		return nil, format, err
	}
	defer rc.Close()
	raw, err := io.ReadAll(rc)
	return raw, format, err
}

// ReadAllTolerant 活跃文件读：尾 frame 撕裂（写一半/崩溃）时返回
// 已解出的完整前缀，不报错；无任何字节且出错才返回错误。
func ReadAllTolerant(path string) ([]byte, error) {
	rc, _, err := OpenTranscript(path)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	raw, err := io.ReadAll(rc)
	if err != nil && len(raw) > 0 {
		return raw, nil
	}
	return raw, err
}

// tailBuffer 只保留最后 max 字节，内存有界。
type tailBuffer struct {
	buf []byte
	max int64
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.buf = append(t.buf, p...)
	if int64(len(t.buf)) > t.max {
		t.buf = append([]byte(nil), t.buf[int64(len(t.buf))-t.max:]...)
	}
	return len(p), nil
}

// TailBytes 返回解压后尾部至多 max 字节。明文走 ReadAt 窗口不全读；
// 压缩流式解压只留尾部。尾 frame 撕裂容忍（判活/尾判定口径）。
func TailBytes(path string, max int64) ([]byte, error) {
	if max <= 0 {
		max = 128 << 10
	}
	resolved := Resolve(path)
	if resolved == "" {
		return nil, os.ErrNotExist
	}
	if !strings.HasSuffix(resolved, ".zst") && !strings.HasSuffix(resolved, ".gz") {
		f, err := os.Open(resolved)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil {
			return nil, err
		}
		start := st.Size() - max
		if start < 0 {
			start = 0
		}
		buf := make([]byte, st.Size()-start)
		if _, err := f.ReadAt(buf, start); err != nil && err != io.EOF {
			return nil, err
		}
		return buf, nil
	}
	rc, _, err := OpenTranscript(resolved)
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	tb := &tailBuffer{max: max}
	_, err = io.Copy(tb, rc)
	if err != nil && len(tb.buf) == 0 {
		return nil, err
	}
	return tb.buf, nil
}

// TailKind 返回尾部最后一条有效记录的 kind（跳过 usage_update）。
// ok=false 表示空/不可解析。富字段判定（dash）应改用 TailBytes 自行解析。
func TailKind(path string) (string, bool) {
	tail, err := TailBytes(path, 128<<10)
	if err != nil || len(tail) == 0 {
		return "", false
	}
	lines := strings.Split(string(tail), "\n")
	usageOnly := false
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line == "" || !strings.HasPrefix(line, "{") {
			continue
		}
		var rec struct {
			K             string `json:"k"`
			Kind          string `json:"kind"`
			Type          string `json:"type"`
			SessionUpdate string `json:"sessionUpdate"`
			P             struct {
				SessionUpdate string `json:"sessionUpdate"`
				Kind          string `json:"kind"`
			} `json:"p"`
		}
		if json.Unmarshal([]byte(line), &rec) != nil {
			continue
		}
		k := rec.K
		if k == "" {
			k = rec.Kind
		}
		if k == "" {
			k = rec.SessionUpdate
		}
		if k == "" {
			k = rec.Type
		}
		if k == "" {
			k = rec.P.SessionUpdate
		}
		if k == "" {
			k = rec.P.Kind
		}
		if (k == "update" || k == "session/update") && rec.P.SessionUpdate == "usage_update" {
			k = "usage_update"
		}
		if k == "" {
			continue
		}
		if k == "usage_update" {
			usageOnly = true
			continue
		}
		return k, true
	}
	if usageOnly {
		return "usage_update", true
	}
	return "", false
}

// AppendWriter 是 .jsonl.zst 标准帧追加写端：每批 Append 一个独立
// zstd frame，Sync 后返回，size/mtime 随批增长（判活契约）。
type AppendWriter struct {
	path string
	mu   sync.Mutex
	f    *os.File
	enc  *zstd.Encoder
}

// OpenAppendWriter 打开（或创建）追加写端。path 必须以 .zst 结尾；
// 已有内容必须是标准 zstd 帧流（BRTZ1 文件拒绝，防混写）。
func OpenAppendWriter(path string) (*AppendWriter, error) {
	if !strings.HasSuffix(path, ".zst") {
		return nil, fmt.Errorf("transcriptz: append writer path must end .zst: %s", path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if st, err := f.Stat(); err == nil && st.Size() > 0 {
		head := make([]byte, len(magic))
		if _, err := f.ReadAt(head, 0); err == nil && bytes.Equal(head, magic) {
			f.Close()
			return nil, fmt.Errorf("transcriptz: %s is BRTZ1 format, refusing mixed append", path)
		}
	}
	enc, err := zstd.NewWriter(nil,
		zstd.WithEncoderLevel(zstd.SpeedDefault),
		zstd.WithEncoderConcurrency(1))
	if err != nil {
		f.Close()
		return nil, err
	}
	return &AppendWriter{path: path, f: f, enc: enc}, nil
}

// Append 把一批明文字节作为一个 frame 落盘并 Sync。空批 no-op。
func (w *AppendWriter) Append(raw []byte) error {
	if len(raw) == 0 {
		return nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	frame := w.enc.EncodeAll(raw, nil)
	if _, err := w.f.Write(frame); err != nil {
		return err
	}
	return w.f.Sync()
}

func (w *AppendWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.enc.Close()
	return w.f.Close()
}

// Snapshot 是一次转录文件观测（判活双快照口径）。
type Snapshot struct {
	Path    string
	Format  Format
	Size    int64
	ModTime time.Time
}

// TakeSnapshot stat 解析后的实际文件（.jsonl 基名双读展开）。
func TakeSnapshot(path string) (Snapshot, error) {
	resolved := Resolve(path)
	if resolved == "" {
		return Snapshot{}, os.ErrNotExist
	}
	st, err := os.Stat(resolved)
	if err != nil {
		return Snapshot{}, err
	}
	_, format, _, _ := ParseName(resolved)
	return Snapshot{Path: resolved, Format: format, Size: st.Size(), ModTime: st.ModTime()}, nil
}

// Grew 报告 cur 相对 prev 是否有新写入。frame 追加保证压缩文件
// size 单调增长；size 不变但 mtime 前进（同大小重写）也算增长。
func Grew(prev, cur Snapshot) bool {
	if cur.Size > prev.Size {
		return true
	}
	return cur.Size != prev.Size && cur.ModTime.After(prev.ModTime)
}

// IsLive 统一判活：mtime 新鲜且尾 kind 非 turn_end/仅 usage_update。
// 明文与 .jsonl.zst 同口径；.gz 归档调用方不得传入（ParseName active）。
func IsLive(snap Snapshot, tailKind string, now time.Time, staleAfter time.Duration) bool {
	if tailKind == "" || tailKind == "turn_end" || tailKind == "usage_update" {
		return false
	}
	if staleAfter > 0 && now.Sub(snap.ModTime) > staleAfter {
		return false
	}
	return true
}
