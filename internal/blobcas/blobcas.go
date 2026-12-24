// Package blobcas is a global content-addressed blob store for large
// payloads (tool results, file contents) that today are stored inline in
// three places: ACP stream, transcript JSONL and session-git snapshots.
//
// Design (OSS survey B, journald DATA dedup + desync CDC):
//   - A payload is stored once, named by sha256; every consumer keeps only
//     a {"$blob":"sha256:<hex>","bytes":N} reference.
//   - Small blobs (< CDCThreshold) are hashed whole. Large blobs are split
//     by content-defined chunking (min 16KiB / avg 64KiB / max 256KiB, the
//     desync 16/64/256 consensus for distribution workloads; restic's
//     ~1MiB backup granularity is too coarse for tool results), so an
//     insertion only invalidates O(1) chunks and near-duplicate payloads
//     share most chunks.
//   - Chunks are zstd-compressed individually under chunks/<aa>/<hash>.zst;
//     a per-blob manifest under blobs/<aa>/<hash>.json lists chunk hashes.
//   - Field extraction threshold is 8KiB: the reference is ~100 bytes, so
//     extraction saves >98% of the field; below 8KiB the manifest/chunk
//     file overhead and extra read syscall outweigh the saving, and the
//     wire truncation limit is 16KiB so sub-8KiB fields are already cheap.
//   - Old inline data needs no migration: lines without a $blob marker are
//     returned byte-identical by both Extract and Expand.
//   - Sweep is the mark-sweep GC (restic prune analogue): callers mark
//     reachable blob hashes from transcripts/snapshots, unmarked manifests
//     and chunks are removed. Global CAS must not be enabled in production
//     before sweep is wired into retention (survey B conclusion 3).
package blobcas

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/klauspost/compress/zstd"
)

const (
	// ExtractThreshold is the minimum string-field size (bytes) extracted
	// into the CAS instead of stored inline.
	ExtractThreshold = 8 << 10
	// CDCThreshold is the minimum blob size split by content-defined
	// chunking; smaller blobs are one whole-hash chunk.
	CDCThreshold = 256 << 10
	chunkMin     = 16 << 10
	chunkAvgBits = 16 // boundary when gear hash low bits are zero: avg 64KiB
	chunkMax     = 256 << 10
	markerKey    = "$blob"
)

// Ref identifies one stored payload.
type Ref struct {
	Hash   string   `json:"hash"` // sha256 hex of the whole payload
	Bytes  int64    `json:"bytes"`
	Chunks []string `json:"chunks"` // sha256 hex per chunk, in order
}

// Store is a blob CAS rooted at a directory physically separate from any
// session worktree (so snapshots never recursively capture the store).
type Store struct{ root string }

func Open(root string) (*Store, error) {
	for _, d := range []string{"chunks", "blobs"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			return nil, err
		}
	}
	return &Store{root: root}, nil
}

func hashHex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func (s *Store) chunkPath(hash string) string {
	return filepath.Join(s.root, "chunks", hash[:2], hash+".zst")
}
func (s *Store) manifestPath(hash string) string {
	return filepath.Join(s.root, "blobs", hash[:2], hash+".json")
}

var zstdEnc, _ = zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault))
var zstdDec, _ = zstd.NewReader(nil)

// writeAtomic writes via tmp+rename; existing file is left untouched.
func writeAtomic(path string, data []byte) error {
	if _, err := os.Stat(path); err == nil {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		if _, serr := os.Stat(path); serr == nil {
			return nil // lost a race with an identical write; content-addressed, same bytes
		}
		return err
	}
	return nil
}

// gear table for fastcdc-style rolling hash (deterministic, no seed state).
var gear [256]uint64

func init() {
	x := uint64(0x9E3779B97F4A7C15)
	for i := range gear {
		x ^= x << 13
		x ^= x >> 7
		x ^= x << 17
		gear[i] = x
	}
}

// chunkBounds returns CDC chunk boundaries for data (>= CDCThreshold).
func chunkBounds(data []byte) []int {
	var bounds []int
	start := 0
	var h uint64
	mask := uint64(1<<chunkAvgBits - 1)
	for i := 0; i < len(data); i++ {
		h = (h << 1) + gear[data[i]]
		n := i - start + 1
		if n >= chunkMax || (n >= chunkMin && h&mask == 0) {
			bounds = append(bounds, i+1)
			start = i + 1
			h = 0
		}
	}
	if start < len(data) {
		bounds = append(bounds, len(data))
	}
	return bounds
}

// Put stores payload (deduplicated) and returns its Ref. Re-Put of the
// same payload writes nothing.
func (s *Store) Put(payload []byte) (Ref, error) {
	ref := Ref{Hash: hashHex(payload), Bytes: int64(len(payload))}
	if _, err := os.Stat(s.manifestPath(ref.Hash)); err == nil {
		// Already stored; recover chunk list from manifest.
		return s.loadManifest(ref.Hash)
	}
	var parts [][]byte
	if len(payload) < CDCThreshold {
		parts = [][]byte{payload}
	} else {
		prev := 0
		for _, b := range chunkBounds(payload) {
			parts = append(parts, payload[prev:b])
			prev = b
		}
	}
	for _, p := range parts {
		ch := hashHex(p)
		ref.Chunks = append(ref.Chunks, ch)
		if _, err := os.Stat(s.chunkPath(ch)); err == nil {
			continue
		}
		comp := zstdEnc.EncodeAll(p, nil)
		if err := writeAtomic(s.chunkPath(ch), comp); err != nil {
			return Ref{}, err
		}
	}
	manifest, err := json.Marshal(ref)
	if err != nil {
		return Ref{}, err
	}
	if err := writeAtomic(s.manifestPath(ref.Hash), manifest); err != nil {
		return Ref{}, err
	}
	return ref, nil
}

func (s *Store) loadManifest(hash string) (Ref, error) {
	b, err := os.ReadFile(s.manifestPath(hash))
	if err != nil {
		return Ref{}, err
	}
	var ref Ref
	if err := json.Unmarshal(b, &ref); err != nil {
		return Ref{}, fmt.Errorf("blobcas manifest %s: %w", hash, err)
	}
	return ref, nil
}

// Has reports whether the blob manifest exists locally (wire have/want).
func (s *Store) Has(hash string) bool {
	_, err := os.Stat(s.manifestPath(hash))
	return err == nil
}

// Get returns the payload for ref, verifying the whole-payload hash.
func (s *Store) Get(ref Ref) ([]byte, error) {
	if len(ref.Chunks) == 0 {
		m, err := s.loadManifest(ref.Hash)
		if err != nil {
			return nil, err
		}
		ref = m
	}
	var buf bytes.Buffer
	buf.Grow(int(ref.Bytes))
	for _, ch := range ref.Chunks {
		comp, err := os.ReadFile(s.chunkPath(ch))
		if err != nil {
			return nil, err
		}
		raw, err := zstdDec.DecodeAll(comp, nil)
		if err != nil {
			return nil, fmt.Errorf("blobcas chunk %s: %w", ch, err)
		}
		if hashHex(raw) != ch {
			return nil, fmt.Errorf("blobcas chunk %s: hash mismatch", ch)
		}
		buf.Write(raw)
	}
	out := buf.Bytes()
	if int64(len(out)) != ref.Bytes || hashHex(out) != ref.Hash {
		return nil, fmt.Errorf("blobcas blob %s: verify failed", ref.Hash)
	}
	return out, nil
}

// Stats walks the store for physical accounting.
type Stats struct {
	PhysicalBytes int64
	Chunks        int
	Manifests     int
}

func (s *Store) Stats() (Stats, error) {
	var st Stats
	err := filepath.Walk(s.root, func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		st.PhysicalBytes += info.Size()
		switch {
		case strings.HasSuffix(path, ".zst"):
			st.Chunks++
		case strings.HasSuffix(path, ".json"):
			st.Manifests++
		}
		return nil
	})
	return st, err
}

// Sweep removes manifests whose hash is not in marked, then chunks not
// referenced by any surviving manifest. Returns bytes removed (or that
// would be removed when dryRun). Callers must mark from every live
// transcript/snapshot reference before a non-dry-run sweep.
func (s *Store) Sweep(marked map[string]bool, dryRun bool) (int64, error) {
	var removed int64
	liveChunks := map[string]bool{}
	manifests, err := filepath.Glob(filepath.Join(s.root, "blobs", "*", "*.json"))
	if err != nil {
		return 0, err
	}
	for _, mp := range manifests {
		hash := strings.TrimSuffix(filepath.Base(mp), ".json")
		if marked[hash] {
			ref, err := s.loadManifest(hash)
			if err != nil {
				return removed, err
			}
			for _, ch := range ref.Chunks {
				liveChunks[ch] = true
			}
			continue
		}
		if info, err := os.Stat(mp); err == nil {
			removed += info.Size()
		}
		if !dryRun {
			if err := os.Remove(mp); err != nil {
				return removed, err
			}
		}
	}
	chunks, err := filepath.Glob(filepath.Join(s.root, "chunks", "*", "*.zst"))
	if err != nil {
		return removed, err
	}
	for _, cp := range chunks {
		hash := strings.TrimSuffix(filepath.Base(cp), ".zst")
		if liveChunks[hash] {
			continue
		}
		if info, err := os.Stat(cp); err == nil {
			removed += info.Size()
		}
		if !dryRun {
			if err := os.Remove(cp); err != nil {
				return removed, err
			}
		}
	}
	return removed, nil
}

// --- JSON field extraction / expansion (transcript lines, snapshots) ---

func decodeJSON(data []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, fmt.Errorf("blobcas: trailing data after JSON value")
	}
	return v, nil
}

// ExtractValue walks a decoded JSON value, replacing string fields of at
// least ExtractThreshold bytes with {"$blob":"sha256:<hex>","bytes":N}.
// Returns the new value and whether anything was extracted.
func ExtractValue(v any, store *Store) (any, bool, error) {
	switch t := v.(type) {
	case string:
		if len(t) < ExtractThreshold {
			return v, false, nil
		}
		ref, err := store.Put([]byte(t))
		if err != nil {
			return nil, false, err
		}
		return map[string]any{markerKey: "sha256:" + ref.Hash, "bytes": json.Number(fmt.Sprint(ref.Bytes))}, true, nil
	case map[string]any:
		changed := false
		for k, elem := range t {
			nv, c, err := ExtractValue(elem, store)
			if err != nil {
				return nil, false, err
			}
			if c {
				t[k] = nv
				changed = true
			}
		}
		return t, changed, nil
	case []any:
		changed := false
		for i, elem := range t {
			nv, c, err := ExtractValue(elem, store)
			if err != nil {
				return nil, false, err
			}
			if c {
				t[i] = nv
				changed = true
			}
		}
		return t, changed, nil
	default:
		return v, false, nil
	}
}

// ExpandValue is the inverse of ExtractValue. Values without markers are
// returned unchanged (old inline data).
func ExpandValue(v any, store *Store) (any, bool, error) {
	switch t := v.(type) {
	case map[string]any:
		if raw, ok := t[markerKey]; ok && len(t) == 2 {
			s, ok := raw.(string)
			if !ok || !strings.HasPrefix(s, "sha256:") {
				return nil, false, fmt.Errorf("blobcas: malformed marker %v", raw)
			}
			payload, err := store.Get(Ref{Hash: strings.TrimPrefix(s, "sha256:")})
			if err != nil {
				return nil, false, err
			}
			return string(payload), true, nil
		}
		changed := false
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			nv, c, err := ExpandValue(t[k], store)
			if err != nil {
				return nil, false, err
			}
			if c {
				t[k] = nv
				changed = true
			}
		}
		return t, changed, nil
	case []any:
		changed := false
		for i, elem := range t {
			nv, c, err := ExpandValue(elem, store)
			if err != nil {
				return nil, false, err
			}
			if c {
				t[i] = nv
				changed = true
			}
		}
		return t, changed, nil
	default:
		return v, false, nil
	}
}

// ExtractLine extracts large string fields from one JSON line. A line with
// nothing to extract is returned byte-identical.
func ExtractLine(line []byte, store *Store) ([]byte, error) {
	v, err := decodeJSON(line)
	if err != nil {
		return nil, err
	}
	nv, changed, err := ExtractValue(v, store)
	if err != nil || !changed {
		return line, err
	}
	return json.Marshal(nv)
}

// ExpandLine expands $blob markers in one JSON line. A line without
// markers (old inline format) is returned byte-identical.
func ExpandLine(line []byte, store *Store) ([]byte, error) {
	if !bytes.Contains(line, []byte(markerKey)) {
		return line, nil
	}
	v, err := decodeJSON(line)
	if err != nil {
		return nil, err
	}
	nv, changed, err := ExpandValue(v, store)
	if err != nil || !changed {
		return line, err
	}
	return json.Marshal(nv)
}

// --- ACP wire have/want (design + interface; executor side is a claim) ---

// WireBlob is the ACP-stream form: reference always, data only when the
// peer does not already have the blob. This turns the second and third
// transfers of the same tool result into a ~100-byte reference.
type WireBlob struct {
	Hash  string `json:"hash"`
	Bytes int64  `json:"bytes"`
	Data  []byte `json:"data,omitempty"` // present only on want
}

// BlobPeer is implemented by the executor/relay side at enable time:
// Has answers have/want negotiation, Fetch pulls a missing blob by hash.
type BlobPeer interface {
	Has(hash string) bool
	Fetch(hash string) ([]byte, error)
}

// EncodeWire builds the wire form given the peer's have-set predicate.
func EncodeWire(ref Ref, payload []byte, peerHas func(hash string) bool) WireBlob {
	w := WireBlob{Hash: ref.Hash, Bytes: ref.Bytes}
	if peerHas == nil || !peerHas(ref.Hash) {
		w.Data = payload
	}
	return w
}

// ResolveWire returns the payload: from Data (storing it for future
// references) or from the local store when only a reference was sent.
func ResolveWire(w WireBlob, store *Store) ([]byte, error) {
	if len(w.Data) > 0 {
		if hashHex(w.Data) != w.Hash {
			return nil, fmt.Errorf("blobcas wire %s: hash mismatch", w.Hash)
		}
		if _, err := store.Put(w.Data); err != nil {
			return nil, err
		}
		return w.Data, nil
	}
	return store.Get(Ref{Hash: w.Hash, Bytes: w.Bytes})
}
