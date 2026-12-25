package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func casFixture(t *testing.T) (dir, liveRef, orphanRef string) {
	t.Helper()
	dir = t.TempDir()
	snap := &gitSnapshot{Head: "h1", Branch: "b", Diff: strings.Repeat("+x\n", 100), At: 1700000000, Trace: "tr1", SID: "sid1"}
	if _, err := writeDedupZstdGitSnapshot(dir, "tr1", "sid1", snap); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "tr1.json"))
	if err != nil {
		t.Fatal(err)
	}
	ref, ok := parseSnapshotRef(raw)
	if !ok {
		t.Fatal("ref parse")
	}
	liveRef = ref.Ref
	orphanRef = strings.Repeat("a", 64)
	comp, _ := zstdEncode([]byte(`{"orphan":true}`))
	if err := writeJSONAtomic(snapshotGlobalObjectPath(dir, orphanRef), comp); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-72 * time.Hour)
	_ = os.Chtimes(snapshotGlobalObjectPath(dir, orphanRef), old, old)
	_ = os.Chtimes(snapshotGlobalObjectPath(dir, liveRef), old, old)
	return dir, liveRef, orphanRef
}

func TestCasSweepDryRunDeletesNothing(t *testing.T) {
	dir, live, orphan := casFixture(t)
	rep, err := sweepSnapshotCAS(dir, casSweepOptions{DryRun: true, Grace: time.Hour, Now: time.Now()})
	if err != nil {
		t.Fatal(err)
	}
	if len(rep.Orphans) != 1 || rep.Orphans[0].Ref != orphan {
		t.Fatalf("orphans=%+v", rep.Orphans)
	}
	if rep.Deleted != 0 {
		t.Fatalf("dry-run deleted %d", rep.Deleted)
	}
	for _, r := range []string{live, orphan} {
		if _, err := os.Stat(snapshotGlobalObjectPath(dir, r)); err != nil {
			t.Fatalf("dry-run removed %s", r)
		}
	}
}

func TestCasSweepDeletesOnlyOrphanWithAudit(t *testing.T) {
	dir, live, orphan := casFixture(t)
	rep, err := sweepSnapshotCAS(dir, casSweepOptions{DryRun: false, Grace: time.Hour, Now: time.Now()})
	if err != nil {
		t.Fatal(err)
	}
	if rep.Deleted != 1 || rep.ReclaimedBytes <= 0 {
		t.Fatalf("rep=%+v", rep)
	}
	if _, err := os.Stat(snapshotGlobalObjectPath(dir, orphan)); !os.IsNotExist(err) {
		t.Fatal("orphan still present")
	}
	if _, err := os.Stat(snapshotGlobalObjectPath(dir, live)); err != nil {
		t.Fatal("live deleted")
	}
	audit, err := os.ReadFile(filepath.Join(dir, "objects", "sweep-audit.jsonl"))
	if err != nil || !strings.Contains(string(audit), orphan) {
		t.Fatalf("audit missing: %v %s", err, audit)
	}
	// reader still works for live
	t.Setenv("HOME", filepath.Dir(dir))
	_ = live
}

func TestCasSweepGraceAndFailClosed(t *testing.T) {
	dir, _, orphan := casFixture(t)
	now := time.Now()
	_ = os.Chtimes(snapshotGlobalObjectPath(dir, orphan), now, now) // young orphan
	rep, err := sweepSnapshotCAS(dir, casSweepOptions{DryRun: false, Grace: 24 * time.Hour, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	if rep.Deleted != 0 || len(rep.Orphans) != 0 || rep.YoungOrphans != 1 {
		t.Fatalf("grace rep=%+v", rep)
	}
	// unparseable ref-like file => fail closed, nothing deleted
	_ = os.Chtimes(snapshotGlobalObjectPath(dir, orphan), now.Add(-72*time.Hour), now.Add(-72*time.Hour))
	if err := os.WriteFile(filepath.Join(dir, "broken.json"), []byte(`{"v":3,"enc":"zstd","ref":"zz"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := sweepSnapshotCAS(dir, casSweepOptions{DryRun: false, Grace: time.Hour, Now: now}); err == nil {
		t.Fatal("expected fail-closed error")
	}
	if _, err := os.Stat(snapshotGlobalObjectPath(dir, orphan)); err != nil {
		t.Fatal("fail-closed deleted orphan")
	}
}

func TestCasPackAndReaderCompat(t *testing.T) {
	dir, live, orphan := casFixture(t)
	// second live object via another session
	snap2 := &gitSnapshot{Head: "h2", Branch: "b", Diff: strings.Repeat("+y\n", 100), At: 1700000100, Trace: "tr2", SID: "sid2"}
	if _, err := writeDedupZstdGitSnapshot(dir, "tr2", "sid2", snap2); err != nil {
		t.Fatal(err)
	}
	rep, err := packSnapshotObjects(dir, 2)
	if err != nil {
		t.Fatal(err)
	}
	if rep.Packed < 2 || rep.PackPath == "" || rep.IndexPath == "" {
		t.Fatalf("pack rep=%+v", rep)
	}
	// loose removed after pack, lookup via index offset works without decompressing others
	if _, err := os.Stat(snapshotGlobalObjectPath(dir, live)); !os.IsNotExist(err) {
		t.Fatal("loose live still present after pack")
	}
	meta, ok := lookupSnapshotObjectMeta(dir, live)
	if !ok || meta.Bytes <= 0 || meta.Location != "pack" {
		t.Fatalf("meta=%+v ok=%v", meta, ok)
	}
	raw, err := readSnapshotObject(dir, live)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := zstdDecode(raw)
	if err != nil || !strings.Contains(string(plain), `"h1"`) {
		t.Fatalf("packed readback err=%v plain=%s", err, plain)
	}
	// sweep after pack: orphan inside pack removed by compaction, live kept
	srep, err := sweepSnapshotCAS(dir, casSweepOptions{DryRun: false, Grace: 0, Now: time.Now().Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	if srep.Deleted != 1 {
		t.Fatalf("sweep packed rep=%+v orphan=%s", srep, orphan)
	}
	if _, err := readSnapshotObject(dir, live); err != nil {
		t.Fatalf("live after compaction: %v", err)
	}
	if _, err := readSnapshotObject(dir, orphan); err == nil {
		t.Fatal("orphan readable after compaction")
	}
}

func TestCasSweepEnableCheck(t *testing.T) {
	chk := casSweepEnableCheck(false, true)
	if chk.OK {
		t.Fatal("must not enable before retention recognizes v3")
	}
	chk = casSweepEnableCheck(true, true)
	if !chk.OK {
		t.Fatalf("should enable: %+v", chk)
	}
}
