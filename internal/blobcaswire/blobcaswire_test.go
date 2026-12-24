package blobcaswire

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/transcriptz"
)

func bigLine() []byte {
	return []byte(`{"role":"tool","content":"` + strings.Repeat("x", 20000) + `"}` + "\n")
}

func envOf(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func TestDefaultOffAndUnknownOff(t *testing.T) {
	for _, v := range []string{"", "off", "0", "bogus"} {
		w, err := FromEnv(envOf(map[string]string{EnvMode: v}))
		if err != nil {
			t.Fatalf("mode %q: %v", v, err)
		}
		if w.Mode() != Off {
			t.Fatalf("mode %q = %v, want off", v, w.Mode())
		}
		out, err := w.ExtractTranscript(bigLine())
		if err != nil || !bytes.Equal(out, bigLine()) {
			t.Fatalf("off must be identity: err=%v equal=%v", err, bytes.Equal(out, bigLine()))
		}
	}
}

func TestShadowOnWithoutRootFailsClosed(t *testing.T) {
	for _, v := range []string{"shadow", "on"} {
		if _, err := FromEnv(envOf(map[string]string{EnvMode: v})); err == nil {
			t.Fatalf("mode %s without root must error", v)
		}
	}
}

func TestShadowCountsButDoesNotRewrite(t *testing.T) {
	root := t.TempDir()
	w, err := FromEnv(envOf(map[string]string{EnvMode: "shadow", EnvRoot: root}))
	if err != nil {
		t.Fatal(err)
	}
	out, err := w.ExtractTranscript(bigLine())
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(out, bigLine()) {
		t.Fatal("shadow must return input unchanged")
	}
	st := w.Stats()
	if st.WouldExtractLines != 1 || st.WouldSaveBytes <= 0 {
		t.Fatalf("shadow stats = %+v", st)
	}
	// Shadow must not write blobs into the store.
	entries, _ := filepath.Glob(filepath.Join(root, "blobs", "*", "*.json"))
	if len(entries) != 0 {
		t.Fatalf("shadow wrote %d manifests", len(entries))
	}
}

func TestOnTranscriptRoundTripAndZstdExpand(t *testing.T) {
	root := t.TempDir()
	w, err := FromEnv(envOf(map[string]string{EnvMode: "on", EnvRoot: root}))
	if err != nil {
		t.Fatal(err)
	}
	plain := append([]byte(`{"role":"user","content":"hi"}`+"\n"), bigLine()...)
	plain = append(plain, []byte("not json\n")...)
	stored, err := w.ExtractTranscript(plain)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(stored, []byte(`"$blob":"sha256:`)) {
		t.Fatalf("no $blob marker in stored: %s", stored[:200])
	}
	if len(stored) >= len(plain) {
		t.Fatalf("stored %d not smaller than plain %d", len(stored), len(plain))
	}
	back, err := w.ExpandTranscript(stored)
	if err != nil {
		t.Fatal(err)
	}
	// Expanded big field must be byte-identical; small lines unchanged.
	if !bytes.Contains(back, []byte(strings.Repeat("x", 20000))) {
		t.Fatal("expanded payload missing")
	}
	if !bytes.Contains(back, []byte("not json\n")) {
		t.Fatal("non-JSON line lost")
	}
	// zstd path: compress stored lines into transcriptz log, expand must
	// decompress first then expand markers.
	logPath := filepath.Join(t.TempDir(), "t.jsonl.zst")
	lg, err := transcriptz.Open(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := lg.Append(stored); err != nil {
		t.Fatal(err)
	}
	lg.Close()
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	back2, err := w.ExpandZstdTranscript(raw)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(back2, []byte(strings.Repeat("x", 20000))) {
		t.Fatal("zstd expand payload missing")
	}
	// Read side works even when write mode is off (canary: expand first).
	wOff, err := FromEnv(envOf(map[string]string{EnvMode: "off", EnvRoot: root}))
	if err != nil {
		t.Fatal(err)
	}
	back3, err := wOff.ExpandTranscript(stored)
	if err != nil || !bytes.Contains(back3, []byte(strings.Repeat("x", 20000))) {
		t.Fatalf("off-mode expand: err=%v", err)
	}
	// Marker without store configured = explicit error, never silent.
	wNone, _ := FromEnv(envOf(nil))
	if _, err := wNone.ExpandTranscript(stored); err == nil {
		t.Fatal("expand marker without root must error")
	}
}

func TestSessionGitSnapshotRoundTripAndRootGuard(t *testing.T) {
	root := t.TempDir()
	w, err := FromEnv(envOf(map[string]string{EnvMode: "on", EnvRoot: root}))
	if err != nil {
		t.Fatal(err)
	}
	snap := []byte(`{"head":"abc","diff":"` + strings.Repeat("d", 30000) + `"}`)
	stored, err := w.ExtractSnapshot(snap)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(stored, []byte(`"$blob":"sha256:`)) {
		t.Fatal("snapshot not extracted")
	}
	back, err := w.ExpandSnapshot(stored)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(back, []byte(strings.Repeat("d", 30000))) {
		t.Fatal("snapshot expand payload missing")
	}
	// Store root inside a worktree must be refused.
	wt := t.TempDir()
	if err := GuardRootOutside(filepath.Join(wt, "cas"), wt); err == nil {
		t.Fatal("root inside worktree must error")
	}
	if err := GuardRootOutside(root, wt); err != nil {
		t.Fatalf("root outside worktree: %v", err)
	}
}

func TestWireHaveWant(t *testing.T) {
	root := t.TempDir()
	w, err := FromEnv(envOf(map[string]string{EnvMode: "on", EnvRoot: root}))
	if err != nil {
		t.Fatal(err)
	}
	payload := []byte(strings.Repeat("p", 20000))
	// Peer has it: reference only.
	wb, err := w.EncodePayload(payload, func(string) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	if len(wb.Data) != 0 || wb.Hash == "" {
		t.Fatalf("have-case wire = %+v", wb)
	}
	got, err := w.ResolvePayload(wb)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("resolve have-case: err=%v equal=%v", err, bytes.Equal(got, payload))
	}
	// Peer wants it: data inline, resolve stores it.
	wb2, err := w.EncodePayload(payload, func(string) bool { return false })
	if err != nil || !bytes.Equal(wb2.Data, payload) {
		t.Fatalf("want-case: err=%v", err)
	}
	// Off mode: always inline, no hash reference semantics.
	wOff, _ := FromEnv(envOf(nil))
	wb3, err := wOff.EncodePayload(payload, func(string) bool { return true })
	if err != nil || !bytes.Equal(wb3.Data, payload) {
		t.Fatalf("off wire must be inline: err=%v", err)
	}
}

func TestRetentionMarkAndSweepDryRunFirst(t *testing.T) {
	root := t.TempDir()
	w, err := FromEnv(envOf(map[string]string{EnvMode: "on", EnvRoot: root}))
	if err != nil {
		t.Fatal(err)
	}
	keep, err := w.ExtractTranscript(bigLine())
	if err != nil {
		t.Fatal(err)
	}
	// An unreferenced blob.
	other := []byte(`{"content":"` + strings.Repeat("y", 20000) + `"}` + "\n")
	if _, err := w.ExtractTranscript(other); err != nil {
		t.Fatal(err)
	}
	marked := MarkFromBytes(keep)
	if len(marked) != 1 {
		t.Fatalf("marked = %v", marked)
	}
	// Default sweep is dry-run: reports bytes, deletes nothing.
	rep, err := w.Sweep(marked)
	if err != nil {
		t.Fatal(err)
	}
	if !rep.DryRun || rep.Marked != 1 || rep.RemovedBytes <= 0 {
		t.Fatalf("dry-run report = %+v", rep)
	}
	entries, _ := filepath.Glob(filepath.Join(root, "blobs", "*", "*.json"))
	if len(entries) != 2 {
		t.Fatalf("dry-run deleted manifests: %d left", len(entries))
	}
	// Real sweep requires the separate gate; empty mark set always refused.
	wReal, err := FromEnv(envOf(map[string]string{EnvMode: "on", EnvRoot: root, EnvSweep: "on"}))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := wReal.Sweep(map[string]bool{}); err == nil {
		t.Fatal("real sweep with empty marks must be refused")
	}
	rep2, err := wReal.Sweep(marked)
	if err != nil {
		t.Fatal(err)
	}
	if rep2.DryRun || rep2.RemovedBytes <= 0 {
		t.Fatalf("real report = %+v", rep2)
	}
	entries, _ = filepath.Glob(filepath.Join(root, "blobs", "*", "*.json"))
	if len(entries) != 1 {
		t.Fatalf("after real sweep manifests = %d, want 1", len(entries))
	}
	// Kept blob still expands.
	if _, err := w.ExpandTranscript(keep); err != nil {
		t.Fatalf("kept blob broken after sweep: %v", err)
	}
}
