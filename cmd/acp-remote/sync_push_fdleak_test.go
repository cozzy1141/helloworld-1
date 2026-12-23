package main

// BRIDGE-PUSH-FD-LEAK-20261223 fail-first：
//   - 同一 workspace+remote 并发时只能有一路真正重写整包（事故里多路同时压
//     ~580MB，deleted_open 越堆越大）；
//   - localDirSize 与 workspace manifest 必须同口径（build/ 曾只被 size 估算
//     排除，tar/manifest 照样打包）。

import (
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/archive"
	"github.com/stickland1101/bridge/internal/client"
)

// fakeSyncClient 是 workspaceSyncClient 的内存实现，可按需阻塞 PushDirStream。
type fakeSyncClient struct {
	mu          sync.Mutex
	files       map[string][]byte
	statExists  bool
	statEntries int
	pushes      int
	inflight    int
	maxInflight int
	probes      chan struct{} // manifest GetFile 探测（缓冲，不阻塞）
	release     chan struct{} // 关闭后 PushDirStream 才返回
}

func newBlockingPushClient() *fakeSyncClient {
	return &fakeSyncClient{
		files:       map[string][]byte{},
		statExists:  true,
		statEntries: 3,
		probes:      make(chan struct{}, 16),
		release:     make(chan struct{}),
	}
}

func (f *fakeSyncClient) Stat(_ context.Context, p string) (client.StatResp, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return client.StatResp{Exists: f.statExists, IsDir: true, Entries: f.statEntries, Path: p}, nil
}

func (f *fakeSyncClient) GetFile(_ context.Context, p string) ([]byte, error) {
	f.mu.Lock()
	data, ok := f.files[p]
	f.mu.Unlock()
	if filepath.Base(p) == archive.WorkspaceManifestFile && f.probes != nil {
		select {
		case f.probes <- struct{}{}:
		default:
		}
	}
	if !ok {
		return nil, fmt.Errorf("%w: %s", client.ErrNotFound, p)
	}
	return append([]byte(nil), data...), nil
}

func (f *fakeSyncClient) PutFile(_ context.Context, remoteDir, name string, data []byte, _ int64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.files[path.Join(remoteDir, name)] = append([]byte(nil), data...)
	return nil
}

func (f *fakeSyncClient) PushDirStream(_ context.Context, _, _ string, _ int64) (int64, error) {
	f.mu.Lock()
	f.pushes++
	f.inflight++
	if f.inflight > f.maxInflight {
		f.maxInflight = f.inflight
	}
	f.mu.Unlock()
	if f.release != nil {
		<-f.release
	}
	f.mu.Lock()
	f.inflight--
	f.mu.Unlock()
	return 0, nil
}

func (f *fakeSyncClient) Exec(_ context.Context, _ client.ExecReq, onEvent func(client.Event)) (int, error) {
	if onEvent != nil {
		onEvent(client.Event{T: "out", D: base64.StdEncoding.EncodeToString([]byte("keep.txt\n"))})
	}
	return 0, nil
}

func writeSyncWorkspace(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for rel, body := range files {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestPushWorkspaceSameTargetIsSingleFlight(t *testing.T) {
	t.Setenv("BRIDGE_STATE_DIR", t.TempDir())
	local := writeSyncWorkspace(t, map[string]string{"keep.txt": "hello\n"})
	remote := "/work/single-flight"
	bc := newBlockingPushClient()
	r := &acpRunner{
		f:   &acpFlags{syncIfMissing: true, syncMaxMB: 64},
		cfg: &acpConfig{localCwd: local, remoteCwd: remote, trace: "t-single-flight"},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	run := func() {
		defer wg.Done()
		errs <- r.maybePushWorkspace(ctx, bc)
	}

	wg.Add(1)
	go run()
	<-bc.probes // 第一路已判定需要推送，正卡在 PushDirStream
	wg.Add(1)
	go run()
	<-bc.probes // 第二路也已判定需要推送，现在应该在等锁
	close(bc.release)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("push: %v", err)
		}
	}

	bc.mu.Lock()
	pushes, maxInflight := bc.pushes, bc.maxInflight
	bc.mu.Unlock()
	if pushes != 1 {
		t.Fatalf("第一路成功并写回 manifest 后，第二路应复用结果：PushDirStream calls=%d，want 1", pushes)
	}
	if maxInflight != 1 {
		t.Fatalf("同一 workspace+remote 并发重写整包：maxInflight=%d，want 1", maxInflight)
	}
}

func TestLocalDirSizeMatchesWorkspaceManifestExclusions(t *testing.T) {
	local := writeSyncWorkspace(t, map[string]string{
		"keep.txt":                string(make([]byte, 100)),
		"build/out.bin":           string(make([]byte, 1000)),
		"node_modules/x/index.js": string(make([]byte, 500)),
	})
	m, err := buildLocalWorkspaceManifest(local)
	if err != nil {
		t.Fatal(err)
	}
	var manifestBytes int64
	for _, e := range m.Manifest {
		manifestBytes += e.Size
		if filepath.ToSlash(e.LogicalPath) == "build/out.bin" {
			t.Error("manifest 不应包含 build/")
		}
	}
	size, err := localDirSize(local)
	if err != nil {
		t.Fatal(err)
	}
	if size != manifestBytes {
		t.Fatalf("localDirSize=%d 与 manifest 口径不一致 manifestBytes=%d（排除表漂移）", size, manifestBytes)
	}
}

func TestPushWorkspaceSequentialRetryReuses(t *testing.T) {
	t.Setenv("BRIDGE_STATE_DIR", t.TempDir())
	local := writeSyncWorkspace(t, map[string]string{"keep.txt": "hello\n"})
	bc := newBlockingPushClient()
	bc.release = nil // 不阻塞：只统计推送次数
	r := &acpRunner{
		f:   &acpFlags{syncMode: "push", syncMaxMB: 64},
		cfg: &acpConfig{localCwd: local, remoteCwd: "/work/retry-reuse", trace: "t-retry-reuse"},
	}
	ctx := context.Background()
	for i := 0; i < 3; i++ {
		if err := r.maybePushWorkspace(ctx, bc); err != nil {
			t.Fatalf("第 %d 次 push: %v", i+1, err)
		}
	}
	bc.mu.Lock()
	pushes := bc.pushes
	bc.mu.Unlock()
	if pushes != 1 {
		t.Fatalf("同一进程重试且远端 manifest 未变时不应重压整包：pushes=%d want 1", pushes)
	}
}
