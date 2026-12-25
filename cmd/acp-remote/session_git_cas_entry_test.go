package main

// §2.3 flag canary 自检 / CAS sweep 生产入口测试（fail-first）：
// 入口不需 -adapter；canary 全绿且默认 off；sweep 默认 dry-run 零删；
// apply 须 retention-v3 + dry-run-clean 双断言过 casSweepEnableCheck，
// 缺一拒绝且零删。

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSessionGitCanaryEntryParsesWithoutAdapter(t *testing.T) {
	f, err := parseAcpFlags([]string{"-session-git-canary"})
	if err != nil {
		t.Fatalf("parseAcpFlags canary: %v", err)
	}
	if !f.sessionGitCanary {
		t.Fatal("sessionGitCanary not set")
	}
	var out bytes.Buffer
	if code := runSessionGitSelfCheck(f, &out); code != 0 {
		t.Fatalf("canary exit=%d out=%s", code, out.String())
	}
	if !strings.Contains(out.String(), "default_off") ||
		!strings.Contains(out.String(), `"ok":true`) {
		t.Fatalf("canary output missing checks: %s", out.String())
	}
}

func seedCasEntryRoot(t *testing.T) (root, liveRef, orphanRef string) {
	t.Helper()
	root = t.TempDir()
	snap := &gitSnapshot{Head: "h", Branch: "b", Dirty: true,
		Diff: "+x\n", At: 1700000000, Trace: "tr-e", SID: "sid-e"}
	if _, err := writeDedupZstdGitSnapshot(root, "tr-e", "sid-e", snap); err != nil {
		t.Fatalf("seed live: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(root, "tr-e.json"))
	if err != nil {
		t.Fatal(err)
	}
	ref, ok := parseSnapshotRef(raw)
	if !ok {
		t.Fatal("seed ref unparseable")
	}
	orphanRef = strings.Repeat("a", 64)
	orphan := snapshotGlobalObjectPath(root, orphanRef)
	if err := writeJSONAtomic(orphan, []byte("orphan")); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-72 * time.Hour)
	if err := os.Chtimes(orphan, old, old); err != nil {
		t.Fatal(err)
	}
	return root, ref.Ref, orphanRef
}

func TestSessionGitCasSweepEntryDryRunAndGate(t *testing.T) {
	root, liveRef, orphanRef := seedCasEntryRoot(t)
	orphan := snapshotGlobalObjectPath(root, orphanRef)
	live := snapshotGlobalObjectPath(root, liveRef)

	// 默认 dry-run：报孤儿、零删。
	f, err := parseAcpFlags([]string{
		"-session-git-cas-sweep", "dry-run", "-session-git-root", root})
	if err != nil {
		t.Fatalf("parse sweep dry-run: %v", err)
	}
	var out bytes.Buffer
	if code := runSessionGitSelfCheck(f, &out); code != 0 {
		t.Fatalf("dry-run exit=%d out=%s", code, out.String())
	}
	if !strings.Contains(out.String(), orphanRef) {
		t.Fatalf("dry-run output missing orphan: %s", out.String())
	}
	if _, err := os.Stat(orphan); err != nil {
		t.Fatalf("dry-run deleted orphan: %v", err)
	}

	// apply 缺双断言：拒绝、零删。
	f2, err := parseAcpFlags([]string{
		"-session-git-cas-sweep", "apply", "-session-git-root", root,
		"-session-git-cas-grace", "0"})
	if err != nil {
		t.Fatalf("parse sweep apply: %v", err)
	}
	out.Reset()
	if code := runSessionGitSelfCheck(f2, &out); code == 0 {
		t.Fatalf("apply without enable assertions must refuse: %s", out.String())
	}
	if _, err := os.Stat(orphan); err != nil {
		t.Fatalf("refused apply deleted orphan: %v", err)
	}

	// apply 双断言齐：只删孤儿，live 保留。
	f3, err := parseAcpFlags([]string{
		"-session-git-cas-sweep", "apply", "-session-git-root", root,
		"-session-git-cas-grace", "0",
		"-session-git-cas-retention-v3", "-session-git-cas-dry-run-clean"})
	if err != nil {
		t.Fatalf("parse sweep apply gated: %v", err)
	}
	out.Reset()
	if code := runSessionGitSelfCheck(f3, &out); code != 0 {
		t.Fatalf("gated apply exit=%d out=%s", code, out.String())
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("gated apply must delete orphan, stat err=%v", err)
	}
	if _, err := os.Stat(live); err != nil {
		t.Fatalf("gated apply deleted live: %v", err)
	}
}
