// Package blobcaswire wires the blobcas CAS store into its four consumers
// (enable claim 2026-12-24): transcript write/read, session-git snapshot
// capture/restore, ACP/relay wire have-want, and retention mark+sweep.
//
// Flag gate (landing != deploy != enable; default off = zero behaviour
// change, unknown values fall back to off like the other bridge gates):
//
//	BRIDGE_BLOB_CAS        off (default) | shadow | on
//	BRIDGE_BLOB_CAS_ROOT   store root; required for shadow/on (fail closed)
//	BRIDGE_BLOB_CAS_SWEEP  dry-run (default) | on  -- separate gate for
//	                       real deletion; sweep stays dry-run until a
//	                       dry-run report has been observed in production
//
// Shadow never rewrites bytes and never writes blobs; it only counts what
// extraction would save. The read side (Expand*) works whenever a root is
// configured, even with mode=off, so a canary can enable expansion before
// extraction (old inline lines stay byte-identical either way). Expanding
// a $blob marker without a configured store is an explicit error, never a
// silent pass-through of the marker.
package blobcaswire

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"github.com/stickland1101/bridge/internal/blobcas"
	"github.com/stickland1101/bridge/internal/transcriptz"
)

const (
	EnvMode  = "BRIDGE_BLOB_CAS"
	EnvRoot  = "BRIDGE_BLOB_CAS_ROOT"
	EnvSweep = "BRIDGE_BLOB_CAS_SWEEP"
)

type Mode int

const (
	Off Mode = iota
	Shadow
	On
)

func (m Mode) String() string {
	switch m {
	case Shadow:
		return "shadow"
	case On:
		return "on"
	default:
		return "off"
	}
}

func parseMode(raw string) Mode {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "shadow", "measure", "count":
		return Shadow
	case "on", "1", "true", "yes", "enable", "enabled":
		return On
	default: // "", off, 0, false and any typo: safe default
		return Off
	}
}

func truthy(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "on", "1", "true", "yes", "enable", "enabled":
		return true
	}
	return false
}

// Stats is the shadow/observability accounting snapshot.
type Stats struct {
	Mode              string
	WouldExtractLines int64
	WouldSaveBytes    int64
	ExtractedLines    int64
	ExpandedLines     int64
	WireRefOnly       int64
	WireInline        int64
}

// Wire is one configured blob-cas wiring instance. Safe for concurrent use
// for the counter fields; the underlying store is content-addressed.
type Wire struct {
	mode       Mode
	root       string
	store      *blobcas.Store
	sweepReal  bool
	mu         sync.Mutex
	wouldLines int64
	wouldSave  int64
	extracted  int64
	expanded   int64
	wireRef    int64
	wireInline int64
}

// FromEnv builds a Wire from the BRIDGE_BLOB_CAS* env gate. getenv may be
// nil (os.Getenv). Shadow/on without a root is an error (fail closed: a
// typo'd enable must not silently run unextracted or, worse, extract into
// an unintended directory). Mode=off with a root still opens the store so
// Expand* can read previously extracted data during rollback/canary.
func FromEnv(getenv func(string) string) (*Wire, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	w := &Wire{
		mode:      parseMode(getenv(EnvMode)),
		root:      strings.TrimSpace(getenv(EnvRoot)),
		sweepReal: truthy(getenv(EnvSweep)),
	}
	if w.mode != Off && w.root == "" {
		return nil, fmt.Errorf("blobcaswire: %s=%s requires %s", EnvMode, w.mode, EnvRoot)
	}
	if w.root != "" {
		st, err := blobcas.Open(w.root)
		if err != nil {
			return nil, fmt.Errorf("blobcaswire: open store %s: %w", w.root, err)
		}
		w.store = st
	}
	return w, nil
}

func (w *Wire) Mode() Mode { return w.mode }
func (w *Wire) Root() string {
	return w.root
}

func (w *Wire) Stats() Stats {
	w.mu.Lock()
	defer w.mu.Unlock()
	return Stats{
		Mode:              w.mode.String(),
		WouldExtractLines: w.wouldLines,
		WouldSaveBytes:    w.wouldSave,
		ExtractedLines:    w.extracted,
		ExpandedLines:     w.expanded,
		WireRefOnly:       w.wireRef,
		WireInline:        w.wireInline,
	}
}

// GuardRootOutside refuses a store root inside (or equal to) a session
// worktree: snapshots must never recursively capture the store itself.
func GuardRootOutside(root, worktree string) error {
	r, err := filepath.Abs(root)
	if err != nil {
		return err
	}
	wt, err := filepath.Abs(worktree)
	if err != nil {
		return err
	}
	rel, err := filepath.Rel(wt, r)
	if err != nil {
		return err
	}
	if rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))) {
		return fmt.Errorf("blobcaswire: store root %s is inside worktree %s", r, wt)
	}
	return nil
}

// --- 1. transcript lines -------------------------------------------------

// splitLines splits keeping the trailing newline on each line; a final
// partial line (no newline) is returned as the last element.
func splitLines(data []byte) [][]byte {
	var lines [][]byte
	for len(data) > 0 {
		i := bytes.IndexByte(data, '\n')
		if i < 0 {
			lines = append(lines, data)
			break
		}
		lines = append(lines, data[:i+1])
		data = data[i+1:]
	}
	return lines
}

// shadowScan counts string fields at/above the extraction threshold in one
// JSON value without writing anything.
func shadowScan(v any) (fields int, save int64) {
	switch t := v.(type) {
	case string:
		if len(t) >= blobcas.ExtractThreshold {
			return 1, int64(len(t)) - 100 // ~reference size
		}
	case map[string]any:
		for _, e := range t {
			f, s := shadowScan(e)
			fields += f
			save += s
		}
	case []any:
		for _, e := range t {
			f, s := shadowScan(e)
			fields += f
			save += s
		}
	}
	return fields, save
}

func (w *Wire) shadowCountLine(line []byte) {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || !json.Valid(trimmed) {
		return
	}
	var v any
	if json.Unmarshal(trimmed, &v) != nil {
		return
	}
	fields, save := shadowScan(v)
	if fields == 0 {
		return
	}
	w.mu.Lock()
	w.wouldLines++
	w.wouldSave += save
	w.mu.Unlock()
}

// ExtractTranscript is the transcript write hook: on mode extracts large
// string fields per JSON line into the CAS; shadow only counts; off is
// identity. Non-JSON lines pass through byte-identical in every mode.
func (w *Wire) ExtractTranscript(data []byte) ([]byte, error) {
	switch w.mode {
	case Off:
		return data, nil
	case Shadow:
		for _, line := range splitLines(data) {
			w.shadowCountLine(line)
		}
		return data, nil
	}
	var out bytes.Buffer
	out.Grow(len(data))
	for _, line := range splitLines(data) {
		nl := bytes.HasSuffix(line, []byte("\n"))
		body := bytes.TrimSuffix(line, []byte("\n"))
		if len(bytes.TrimSpace(body)) == 0 || !json.Valid(bytes.TrimSpace(body)) {
			out.Write(line)
			continue
		}
		ext, err := blobcas.ExtractLine(bytes.TrimSpace(body), w.store)
		if err != nil {
			return nil, fmt.Errorf("blobcaswire: extract transcript line: %w", err)
		}
		if !bytes.Equal(ext, bytes.TrimSpace(body)) {
			w.mu.Lock()
			w.extracted++
			w.mu.Unlock()
		}
		out.Write(ext)
		if nl {
			out.WriteByte('\n')
		}
	}
	return out.Bytes(), nil
}

// ExpandTranscript is the transcript read hook. Lines without markers
// (old inline format) pass through byte-identical; markers require a
// configured store.
func (w *Wire) ExpandTranscript(data []byte) ([]byte, error) {
	if !bytes.Contains(data, []byte(`"$blob"`)) {
		return data, nil
	}
	if w.store == nil {
		return nil, fmt.Errorf("blobcaswire: $blob marker present but %s not configured", EnvRoot)
	}
	var out bytes.Buffer
	out.Grow(len(data))
	for _, line := range splitLines(data) {
		nl := bytes.HasSuffix(line, []byte("\n"))
		body := bytes.TrimSuffix(line, []byte("\n"))
		if !bytes.Contains(body, []byte(`"$blob"`)) {
			out.Write(line)
			continue
		}
		exp, err := blobcas.ExpandLine(bytes.TrimSpace(body), w.store)
		if err != nil {
			return nil, fmt.Errorf("blobcaswire: expand transcript line: %w", err)
		}
		w.mu.Lock()
		w.expanded++
		w.mu.Unlock()
		out.Write(exp)
		if nl {
			out.WriteByte('\n')
		}
	}
	return out.Bytes(), nil
}

// ExpandZstdTranscript expands a stored transcript: decompress the zstd
// transcript log first, then expand $blob markers (claim order).
func (w *Wire) ExpandZstdTranscript(data []byte) ([]byte, error) {
	plain, err := transcriptz.DecompressAll(data)
	if err != nil {
		return nil, fmt.Errorf("blobcaswire: decompress transcript: %w", err)
	}
	return w.ExpandTranscript(plain)
}

// --- 2. session-git snapshot ---------------------------------------------

// ExtractSnapshot is the session-git capture hook (whole JSON document).
// Callers must place the store root outside the worktree (GuardRootOutside).
func (w *Wire) ExtractSnapshot(data []byte) ([]byte, error) {
	switch w.mode {
	case Off:
		return data, nil
	case Shadow:
		w.shadowCountLine(data)
		return data, nil
	}
	if !json.Valid(bytes.TrimSpace(data)) {
		return data, nil
	}
	ext, err := blobcas.ExtractLine(bytes.TrimSpace(data), w.store)
	if err != nil {
		return nil, fmt.Errorf("blobcaswire: extract snapshot: %w", err)
	}
	if !bytes.Equal(ext, bytes.TrimSpace(data)) {
		w.mu.Lock()
		w.extracted++
		w.mu.Unlock()
	}
	return ext, nil
}

// ExpandSnapshot is the session-git restore hook.
func (w *Wire) ExpandSnapshot(data []byte) ([]byte, error) {
	if !bytes.Contains(data, []byte(`"$blob"`)) {
		return data, nil
	}
	if w.store == nil {
		return nil, fmt.Errorf("blobcaswire: $blob marker present but %s not configured", EnvRoot)
	}
	exp, err := blobcas.ExpandLine(bytes.TrimSpace(data), w.store)
	if err != nil {
		return nil, fmt.Errorf("blobcaswire: expand snapshot: %w", err)
	}
	w.mu.Lock()
	w.expanded++
	w.mu.Unlock()
	return exp, nil
}

// --- 3. ACP / relay wire have-want ---------------------------------------

// EncodePayload is the executor ACP hook: on mode stores the payload and
// sends reference-only when the peer already has it; off/shadow always
// send inline (shadow counts the would-be reference-only transfers).
func (w *Wire) EncodePayload(payload []byte, peerHas func(hash string) bool) (blobcas.WireBlob, error) {
	sum := sha256.Sum256(payload)
	hash := hex.EncodeToString(sum[:])
	if w.mode != On {
		if w.mode == Shadow && peerHas != nil && peerHas(hash) {
			w.mu.Lock()
			w.wouldLines++
			w.wouldSave += int64(len(payload)) - 100
			w.mu.Unlock()
		}
		w.mu.Lock()
		w.wireInline++
		w.mu.Unlock()
		return blobcas.WireBlob{Hash: hash, Bytes: int64(len(payload)), Data: payload}, nil
	}
	ref, err := w.store.Put(payload)
	if err != nil {
		return blobcas.WireBlob{}, fmt.Errorf("blobcaswire: wire put: %w", err)
	}
	wb := blobcas.EncodeWire(ref, payload, peerHas)
	w.mu.Lock()
	if len(wb.Data) == 0 {
		w.wireRef++
	} else {
		w.wireInline++
	}
	w.mu.Unlock()
	return wb, nil
}

// ResolvePayload is the relay/receiver hook: inline data is verified and
// stored for future references; reference-only resolves from the store.
func (w *Wire) ResolvePayload(wb blobcas.WireBlob) ([]byte, error) {
	if len(wb.Data) > 0 && w.store == nil {
		sum := sha256.Sum256(wb.Data)
		if hex.EncodeToString(sum[:]) != wb.Hash {
			return nil, fmt.Errorf("blobcaswire: wire %s hash mismatch", wb.Hash)
		}
		return wb.Data, nil
	}
	if w.store == nil {
		return nil, fmt.Errorf("blobcaswire: reference-only wire blob but %s not configured", EnvRoot)
	}
	return blobcas.ResolveWire(wb, w.store)
}

// Has answers have/want negotiation from the local store.
func (w *Wire) Has(hash string) bool {
	return w.store != nil && w.store.Has(hash)
}

// --- 4. retention mark + sweep -------------------------------------------

var markerRe = regexp.MustCompile(`"\$blob"\s*:\s*"sha256:([0-9a-f]{64})"`)

// MarkFromBytes collects reachable blob hashes from transcript/snapshot
// bytes (works on extracted lines and whole documents alike).
func MarkFromBytes(data []byte) map[string]bool {
	marked := map[string]bool{}
	for _, m := range markerRe.FindAllSubmatch(data, -1) {
		marked[string(m[1])] = true
	}
	return marked
}

// MarkFromFiles collects reachable hashes from files; unreadable files are
// an error, never silently treated as "no references" (that would make a
// real sweep delete live blobs).
func MarkFromFiles(paths []string) (map[string]bool, error) {
	marked := map[string]bool{}
	for _, p := range paths {
		b, err := os.ReadFile(p)
		if err != nil {
			return nil, fmt.Errorf("blobcaswire: mark scan %s: %w", p, err)
		}
		for h := range MarkFromBytes(b) {
			marked[h] = true
		}
	}
	return marked, nil
}

// SweepReport is one retention sweep outcome (dry-run reports the bytes
// that would be removed).
type SweepReport struct {
	DryRun       bool
	Marked       int
	RemovedBytes int64
}

// Sweep runs mark-sweep GC. It is dry-run unless BRIDGE_BLOB_CAS_SWEEP=on;
// a real sweep with an empty mark set is refused outright (an empty scan
// almost certainly means the scan missed the live references, and deleting
// everything is unrecoverable).
func (w *Wire) Sweep(marked map[string]bool) (SweepReport, error) {
	if w.store == nil {
		return SweepReport{}, fmt.Errorf("blobcaswire: sweep requires %s", EnvRoot)
	}
	dryRun := !w.sweepReal
	if !dryRun && len(marked) == 0 {
		return SweepReport{}, fmt.Errorf("blobcaswire: refusing real sweep with empty mark set")
	}
	removed, err := w.store.Sweep(marked, dryRun)
	if err != nil {
		return SweepReport{}, fmt.Errorf("blobcaswire: sweep: %w", err)
	}
	return SweepReport{DryRun: dryRun, Marked: len(marked), RemovedBytes: removed}, nil
}
