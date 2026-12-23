// Package transcriptz implements an append-only zstd transcript log and a
// size-bounded tool-output truncator.
//
// The log is deliberately not a normal .zst file: a transcript grows forever,
// so rewriting or re-compressing the whole file on every pull would defeat the
// point. Instead every append writes one independent zstd frame with a small
// JSON header:
//
//	magic "BRTZ1\n"
//	[u32 header length][header JSON][zstd frame]
//	...
//
// The header carries the uncompressed offset/length, the sha256 of the
// uncompressed bytes and the previous frame hash. A frame hash is
// sha256(header JSON || frame bytes), so readers can verify the chain in one
// forward pass and detect a truncated, reordered or edited log. Appending only
// ever writes at EOF; there is no rolling checksum and no in-place rewrite.
// A small <path>.head sidecar records the chain head so the last frame is
// anchored too; it is rebuilt from the log if missing.
package transcriptz

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"

	"github.com/klauspost/compress/zstd"
)

var magic = []byte("BRTZ1\n")

const (
	formatVersion = 1
	maxFrameRaw   = 1 << 20
)

type frameHeader struct {
	V      int    `json:"v"`
	Seq    int    `json:"seq"`
	Off    int64  `json:"off"`
	Raw    int    `json:"raw"`
	Zst    int    `json:"zst"`
	RawSHA string `json:"raw_sha256"`
	Prev   string `json:"prev"`
}

type headState struct {
	V    int    `json:"v"`
	Seq  int    `json:"seq"`
	Off  int64  `json:"off"`
	Raw  int64  `json:"raw"`
	Zst  int64  `json:"zst"`
	Head string `json:"head"`
}

// Stats is a verified summary of a log.
type Stats struct {
	Frames     int     `json:"frames"`
	RawBytes   int64   `json:"raw_bytes"`
	StoredSize int64   `json:"stored_bytes"`
	Ratio      float64 `json:"ratio"`
	Head       string  `json:"head"`
}

// Log is a single-writer append-only compressed transcript.
type Log struct {
	path string
	mu   sync.Mutex
	f    *os.File
	enc  *zstd.Encoder
	dec  *zstd.Decoder

	seq  int
	off  int64
	head string
}

// Open opens (or creates) the log at path, verifies the existing chain and
// truncates a torn trailing frame left by a crash. The caller owns the file
// for the lifetime of the Log; concurrent appends are serialized by mu.
func Open(path string) (*Log, error) {
	if path == "" {
		return nil, fmt.Errorf("transcriptz: empty path")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	enc, err := zstd.NewWriter(nil,
		zstd.WithEncoderLevel(zstd.SpeedBestCompression),
		zstd.WithEncoderConcurrency(1))
	if err != nil {
		return nil, err
	}
	dec, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
	if err != nil {
		enc.Close()
		return nil, err
	}
	l := &Log{path: path, enc: enc, dec: dec}
	if err := l.openAndScan(); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

func (l *Log) Path() string { return l.path }

func (l *Log) openAndScan() error {
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	l.f = f
	st, err := f.Stat()
	if err != nil {
		return err
	}
	if st.Size() == 0 {
		if _, err := f.Write(magic); err != nil {
			return err
		}
		if err := f.Sync(); err != nil {
			return err
		}
	}
	valid, seq, off, head, raw, zst, err := scanChain(f, l.dec)
	if err != nil {
		return err
	}
	if err := f.Truncate(valid); err != nil {
		return err
	}
	if _, err := f.Seek(0, io.SeekEnd); err != nil {
		return err
	}
	l.seq, l.off, l.head = seq, off, head
	// Rebuild the head sidecar if it is missing or disagrees with the log.
	want := headState{V: formatVersion, Seq: seq, Off: off, Raw: raw, Zst: zst, Head: head}
	_ = writeHead(l.headPath(), want)
	return nil
}

func (l *Log) headPath() string { return l.path + ".head" }

// scanChain reads frames until EOF or the first incomplete/corrupt frame.
// It returns the byte offset of the valid prefix so open can truncate a torn
// tail. A complete but hash-mismatched frame is an error (real corruption),
// while a short tail is treated as an interrupted append.
func scanChain(f *os.File, dec *zstd.Decoder) (valid int64, seq int, off int64, head string, raw, zst int64, err error) {
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		return
	}
	gotMagic := make([]byte, len(magic))
	if _, err = io.ReadFull(f, gotMagic); err != nil {
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			err = nil
		}
		return
	}
	if !bytes.Equal(gotMagic, magic) {
		err = fmt.Errorf("transcriptz: bad magic in %s", f.Name())
		return
	}
	valid = int64(len(magic))
	prev := ""
	for {
		var lenBuf [4]byte
		if _, e := io.ReadFull(f, lenBuf[:]); e != nil {
			if e == io.EOF || e == io.ErrUnexpectedEOF {
				break
			}
			err = e
			return
		}
		hlen := int(binary.LittleEndian.Uint32(lenBuf[:]))
		if hlen <= 0 || hlen > 1<<20 {
			break // torn/garbage tail
		}
		hbuf := make([]byte, hlen)
		if _, e := io.ReadFull(f, hbuf); e != nil {
			break
		}
		var h frameHeader
		if e := json.Unmarshal(hbuf, &h); e != nil {
			break
		}
		if h.V != formatVersion || h.Raw <= 0 || h.Zst <= 0 {
			break
		}
		payload := make([]byte, h.Zst)
		if _, e := io.ReadFull(f, payload); e != nil {
			break
		}
		if h.Prev != prev {
			err = fmt.Errorf("transcriptz: hash chain broken at seq=%d", h.Seq)
			return
		}
		fh := frameHash(hbuf, payload)
		rawBytes, e := dec.DecodeAll(payload, nil)
		if e != nil {
			err = fmt.Errorf("transcriptz: frame %d decompress: %w", h.Seq, e)
			return
		}
		rs := sha256.Sum256(rawBytes)
		if len(rawBytes) != h.Raw || hex.EncodeToString(rs[:]) != h.RawSHA {
			err = fmt.Errorf("transcriptz: frame %d raw hash/length mismatch", h.Seq)
			return
		}
		prev = fh
		seq = h.Seq
		off += int64(h.Raw)
		raw += int64(h.Raw)
		zst += int64(h.Zst)
		valid += int64(4 + hlen + h.Zst)
	}
	head = prev
	return
}

func frameHash(header, payload []byte) string {
	h := sha256.New()
	h.Write(header)
	h.Write(payload)
	return hex.EncodeToString(h.Sum(nil))
}

// Append compresses raw and writes it as one or more frames. The write is at
// EOF only; a successful return means the frames and the head sidecar are on
// disk.
func (l *Log) Append(raw []byte) error {
	if len(raw) == 0 {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	for len(raw) > 0 {
		n := len(raw)
		if n > maxFrameRaw {
			n = maxFrameRaw
		}
		if err := l.appendFrame(raw[:n]); err != nil {
			return err
		}
		raw = raw[n:]
	}
	return nil
}

func (l *Log) appendFrame(raw []byte) error {
	payload := l.enc.EncodeAll(raw, nil)
	rs := sha256.Sum256(raw)
	h := frameHeader{
		V: formatVersion, Seq: l.seq + 1, Off: l.off,
		Raw: len(raw), Zst: len(payload),
		RawSHA: hex.EncodeToString(rs[:]), Prev: l.head,
	}
	hbuf, err := json.Marshal(h)
	if err != nil {
		return err
	}
	var lenBuf [4]byte
	binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(hbuf)))
	if _, err := l.f.Write(lenBuf[:]); err != nil {
		return err
	}
	if _, err := l.f.Write(hbuf); err != nil {
		return err
	}
	if _, err := l.f.Write(payload); err != nil {
		return err
	}
	if err := l.f.Sync(); err != nil {
		return err
	}
	l.seq++
	l.off += int64(len(raw))
	l.head = frameHash(hbuf, payload)
	st, err := l.f.Stat()
	if err != nil {
		return err
	}
	return writeHead(l.headPath(), headState{
		V: formatVersion, Seq: l.seq, Off: l.off, Raw: l.off, Zst: st.Size(), Head: l.head,
	})
}

func writeHead(path string, st headState) error {
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	tmp, err := os.CreateTemp(filepath.Dir(path), ".head-*")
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
	return os.Rename(name, path)
}

// Offset returns the uncompressed byte offset at the end of the log.
func (l *Log) Offset() int64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.off
}

// ReadFrom decompresses from uncompressed offset and returns at most max
// bytes (max<=0 means no limit). It verifies the chain and every raw hash on
// the way, so a corrupt log never returns silently wrong transcript bytes.
func (l *Log) ReadFrom(offset int64, max int) ([]byte, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if offset < 0 {
		return nil, fmt.Errorf("transcriptz: negative offset")
	}
	f, err := os.Open(l.path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if _, err := f.Seek(int64(len(magic)), io.SeekStart); err != nil {
		return nil, err
	}
	var out bytes.Buffer
	var pos int64
	prev := ""
	for {
		h, hbuf, payload, ok, err := readFrame(f)
		if err != nil {
			return nil, err
		}
		if !ok {
			break
		}
		if h.Prev != prev {
			return nil, fmt.Errorf("transcriptz: hash chain broken at seq=%d", h.Seq)
		}
		prev = frameHash(hbuf, payload)
		if pos+int64(h.Raw) <= offset {
			pos += int64(h.Raw)
			continue
		}
		raw, err := l.dec.DecodeAll(payload, nil)
		if err != nil {
			return nil, fmt.Errorf("transcriptz: frame %d decompress: %w", h.Seq, err)
		}
		rs := sha256.Sum256(raw)
		if len(raw) != h.Raw || hex.EncodeToString(rs[:]) != h.RawSHA {
			return nil, fmt.Errorf("transcriptz: frame %d raw hash mismatch", h.Seq)
		}
		start := int(offset - pos)
		if start < 0 {
			start = 0
		}
		out.Write(raw[start:])
		pos += int64(h.Raw)
		if max > 0 && out.Len() >= max {
			return out.Bytes()[:max], nil
		}
	}
	return out.Bytes(), nil
}

// readFrame reads one frame and returns the exact header bytes (needed for
// chain verification) plus the payload. ok=false at a clean EOF/partial tail:
// a concurrent writer may be in the middle of an append.
func readFrame(f *os.File) (frameHeader, []byte, []byte, bool, error) {
	var h frameHeader
	var lenBuf [4]byte
	if _, err := io.ReadFull(f, lenBuf[:]); err != nil {
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			return h, nil, nil, false, nil
		}
		return h, nil, nil, false, err
	}
	hlen := int(binary.LittleEndian.Uint32(lenBuf[:]))
	if hlen <= 0 || hlen > 1<<20 {
		return h, nil, nil, false, nil
	}
	hbuf := make([]byte, hlen)
	if _, err := io.ReadFull(f, hbuf); err != nil {
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			return h, nil, nil, false, nil
		}
		return h, nil, nil, false, err
	}
	if err := json.Unmarshal(hbuf, &h); err != nil {
		return h, nil, nil, false, nil
	}
	payload := make([]byte, h.Zst)
	if _, err := io.ReadFull(f, payload); err != nil {
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			return h, nil, nil, false, nil
		}
		return h, nil, nil, false, err
	}
	return h, hbuf, payload, true, nil
}

// Materialize writes the fully decompressed transcript to dst atomically.
func (l *Log) Materialize(dst string) error {
	data, err := l.ReadFrom(0, 0)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".materialize-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, dst)
}

// Verify scans the whole log, checking the hash chain and raw hashes, and
// returns its stats. It also checks the head sidecar when present.
func (l *Log) Verify() (Stats, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	f, err := os.Open(l.path)
	if err != nil {
		return Stats{}, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return Stats{}, err
	}
	if _, err := f.Seek(int64(len(magic)), io.SeekStart); err != nil {
		return Stats{}, err
	}
	var out Stats
	prev := ""
	for {
		h, hbuf, payload, ok, err := readFrame(f)
		if err != nil {
			return out, err
		}
		if !ok {
			break
		}
		if h.Prev != prev {
			return out, fmt.Errorf("transcriptz: hash chain broken at seq=%d", h.Seq)
		}
		prev = frameHash(hbuf, payload)
		raw, err := l.dec.DecodeAll(payload, nil)
		if err != nil {
			return out, fmt.Errorf("transcriptz: frame %d decompress: %w", h.Seq, err)
		}
		rs := sha256.Sum256(raw)
		if len(raw) != h.Raw || hex.EncodeToString(rs[:]) != h.RawSHA {
			return out, fmt.Errorf("transcriptz: frame %d raw hash mismatch", h.Seq)
		}
		out.Frames++
		out.RawBytes += int64(h.Raw)
	}
	out.StoredSize = st.Size()
	if out.RawBytes > 0 {
		out.Ratio = float64(out.StoredSize) / float64(out.RawBytes)
	}
	out.Head = prev
	if b, err := os.ReadFile(l.headPath()); err == nil {
		var hs headState
		if json.Unmarshal(b, &hs) == nil && hs.Head != "" && hs.Head != prev {
			return out, fmt.Errorf("transcriptz: head sidecar %s != log head %s", hs.Head, prev)
		}
	}
	return out, nil
}

// Close releases the codec resources. The file is not removed.
func (l *Log) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.enc != nil {
		l.enc.Close()
		l.enc = nil
	}
	if l.dec != nil {
		l.dec.Close()
		l.dec = nil
	}
	if l.f != nil {
		err := l.f.Close()
		l.f = nil
		return err
	}
	return nil
}

// DecompressAll decodes a transcriptz log held in memory. A normal zstd
// stream is also accepted for migration.
func DecompressAll(data []byte) ([]byte, error) {
	if len(data) == 0 {
		return nil, nil
	}
	if !bytes.HasPrefix(data, magic) {
		dec, err := zstd.NewReader(nil)
		if err != nil {
			return nil, err
		}
		defer dec.Close()
		return dec.DecodeAll(data, nil)
	}
	dec, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
	if err != nil {
		return nil, err
	}
	defer dec.Close()
	r := bytes.NewReader(data[len(magic):])
	var out bytes.Buffer
	prev := ""
	for {
		var lenBuf [4]byte
		if _, err := io.ReadFull(r, lenBuf[:]); err != nil {
			if err == io.EOF {
				break
			}
			return nil, err
		}
		hlen := int(binary.LittleEndian.Uint32(lenBuf[:]))
		hbuf := make([]byte, hlen)
		if _, err := io.ReadFull(r, hbuf); err != nil {
			return nil, err
		}
		var h frameHeader
		if err := json.Unmarshal(hbuf, &h); err != nil {
			return nil, err
		}
		payload := make([]byte, h.Zst)
		if _, err := io.ReadFull(r, payload); err != nil {
			return nil, err
		}
		if h.Prev != prev {
			return nil, fmt.Errorf("transcriptz: hash chain broken at seq=%d", h.Seq)
		}
		prev = frameHash(hbuf, payload)
		raw, err := dec.DecodeAll(payload, nil)
		if err != nil {
			return nil, err
		}
		rs := sha256.Sum256(raw)
		if len(raw) != h.Raw || hex.EncodeToString(rs[:]) != h.RawSHA {
			return nil, fmt.Errorf("transcriptz: frame %d raw hash mismatch", h.Seq)
		}
		out.Write(raw)
	}
	return out.Bytes(), nil
}

// IsLog reports whether data starts with the transcriptz magic.
func IsLog(data []byte) bool { return bytes.HasPrefix(data, magic) }
