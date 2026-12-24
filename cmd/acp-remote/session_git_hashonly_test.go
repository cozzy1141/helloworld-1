package main

// 流量去重 fail-first：session-git 无变更时只传 hash（meta+fingerprint），
// 不再每 90s 重传 diff + untracked 内容；有变更才全量抓。

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/client"
)

type countingSnapshotExec struct {
	inner    snapshotExecer
	calls    []string
	outBytes int
}

func (e *countingSnapshotExec) Exec(ctx context.Context, r client.ExecReq, onEvent func(client.Event)) (int, error) {
	e.calls = append(e.calls, strings.Join(r.Argv, " "))
	return e.inner.Exec(ctx, r, func(ev client.Event) {
		e.outBytes += len(execEventText(ev))
		if onEvent != nil {
			onEvent(ev)
		}
	})
}

func (e *countingSnapshotExec) contentCalls() int {
	n := 0
	for _, c := range e.calls {
		// diff 抓取脚本含 @STAT；untracked 内容脚本含 base64。
		if strings.Contains(c, "@ENDSTAT") || strings.Contains(c, "base64") {
			n++
		}
	}
	return n
}

func TestSessionGitHashOnlyWhenUnchanged(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "lane-hashonly")
	initSnapshotRepo(t, dir)
	writeTestFile(t, filepath.Join(dir, "a.txt"), "base\nwip-line\n")
	writeTestFile(t, filepath.Join(dir, "new.txt"), strings.Repeat("untracked-body\n", 200))

	ex := &countingSnapshotExec{inner: &localSnapshotExec{}}
	snap1, err := captureRemoteGitSnapshotPrev(context.Background(), ex, "tr-h", "sid-h",
		[]string{dir}, time.Now().Add(24*time.Hour), nil)
	if err != nil {
		t.Fatalf("首抓: %v", err)
	}
	if len(snap1.Repos) != 1 || snap1.Repos[0].Fingerprint == "" {
		t.Fatalf("首抓应带 fingerprint: %+v", snap1.Repos)
	}
	if snap1.Repos[0].HashOnly {
		t.Fatal("首抓不应 hash-only")
	}
	if ex.contentCalls() == 0 {
		t.Fatal("首抓应抓 diff/untracked 内容")
	}
	fullBytes := ex.outBytes

	// 无变更第二轮：只许 meta/hash，不许内容抓取；内容复用上一份。
	ex2 := &countingSnapshotExec{inner: &localSnapshotExec{}}
	snap2, err := captureRemoteGitSnapshotPrev(context.Background(), ex2, "tr-h", "sid-h",
		[]string{dir}, time.Now().Add(24*time.Hour), snap1)
	if err != nil {
		t.Fatalf("二抓: %v", err)
	}
	if ex2.contentCalls() != 0 {
		t.Fatalf("无变更禁止重传 diff/untracked，contentCalls=%d calls=%v", ex2.contentCalls(), ex2.calls)
	}
	r2 := snap2.Repos[0]
	if !r2.HashOnly || r2.Fingerprint != snap1.Repos[0].Fingerprint {
		t.Fatalf("二抓应 hash-only 且 fingerprint 一致: %+v", r2)
	}
	if r2.Diff != snap1.Repos[0].Diff || len(r2.UntrackedContents) != len(snap1.Repos[0].UntrackedContents) {
		t.Fatal("hash-only 应复用上一份 diff/untracked 内容")
	}
	if ex2.outBytes >= fullBytes/2 {
		t.Fatalf("hash-only 传输应显著小于全量: hashonly=%d full=%d", ex2.outBytes, fullBytes)
	}
	if !snapshotsEqual(snap1, snap2) {
		t.Fatal("hash-only 快照与上一份应判等（不重写盘）")
	}

	// 有变更：fingerprint 变、全量重抓、新内容入快照。
	writeTestFile(t, filepath.Join(dir, "a.txt"), "base\nwip-line\nsecond-change\n")
	ex3 := &countingSnapshotExec{inner: &localSnapshotExec{}}
	snap3, err := captureRemoteGitSnapshotPrev(context.Background(), ex3, "tr-h", "sid-h",
		[]string{dir}, time.Now().Add(24*time.Hour), snap2)
	if err != nil {
		t.Fatalf("三抓: %v", err)
	}
	if snap3.Repos[0].HashOnly || ex3.contentCalls() == 0 {
		t.Fatalf("有变更应全量重抓: hashOnly=%v contentCalls=%d", snap3.Repos[0].HashOnly, ex3.contentCalls())
	}
	if snap3.Repos[0].Fingerprint == snap1.Repos[0].Fingerprint ||
		!strings.Contains(snap3.Repos[0].Diff, "second-change") {
		t.Fatalf("变更后 fingerprint/diff 应更新: %+v", snap3.Repos[0])
	}
}
