package main

// 跨租约迁移的本地集成测试（ROOTFIX-L3）。
//
// 两个真执行端（internal/server）+ 两个假 adapter，全程走真实链路：
//   runTargets -> sessionclient -> ws -> 执行端 -> adapter(stdin/stdout)
//
// 剧本：
//   1. 会话建立在 lease-a 上，prompt#1 拿到 from-A 的输出（turn_end 触发同步）；
//   2. lease-a 的 runtime 被回收（server 直接销毁会话 + 关监听 = 1006，
//      重拨也连不上）；
//   3. acp-remote 不退出：把控制面的会话文件推到 lease-b，initialize +
//      session/load 重建同一条 ACP 会话，codeg 侧 sessionId/trace 不变；
//   4. prompt#2 落到 lease-b，输出继续（from-B），且 session/load 的回放
//      内容不会重复推给 codeg。

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/sched"
	"github.com/stickland1101/bridge/internal/server"
	"github.com/stickland1101/bridge/internal/sessionfile"
	"github.com/stickland1101/bridge/internal/sessionlog"
)

// streamSink 是线程安全的输出收集器（可按子串等待）。
type streamSink struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (s *streamSink) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.Write(p)
}

func (s *streamSink) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.String()
}

// waitFor 等到输出里出现 substr（或超时）。
func (s *streamSink) waitFor(t *testing.T, substr string, timeout time.Duration) bool {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if strings.Contains(s.String(), substr) {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	return false
}

// logRecorder 收集 logf，并按子串等待（迁移进度信号）。
type logRecorder struct {
	mu    sync.Mutex
	lines []string
}

func (l *logRecorder) logf(format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.lines) >= 2000 { // 防重试类的日志无限膨胀
		return
	}
	l.lines = append(l.lines, fmt.Sprintf(format, args...))
}

func (l *logRecorder) has(substr string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, s := range l.lines {
		if strings.Contains(s, substr) {
			return true
		}
	}
	return false
}

func (l *logRecorder) waitFor(t *testing.T, substr string, timeout time.Duration) bool {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if l.has(substr) {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	return false
}

// adapterScript 写一个假 adapter：按 ACP 报文回应 initialize / session/new /
// session/load / session/prompt。
//
// 输出的标记取 $HOME 的 basename（执行端把 ChildHome 当子进程 HOME），
// 所以同一个 adapter 在两条租约上会分别打出 from-home-lease-a /
// from-home-lease-b——正好用来断言「迁移后是新租约在继续产出」。
func adapterScript(t *testing.T, dir string) string {
	t.Helper()
	script := fmt.Sprintf(`#!/bin/sh
tag=$(basename "$HOME")
reply() {
  line="$1"; res="$2"
  id=$(printf '%%s' "$line" | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  if [ -n "$id" ]; then
    printf '{"jsonrpc":"2.0","id":"%%s","result":%%s}\n' "$id" "$res"
    return
  fi
  id=$(printf '%%s' "$line" | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p')
  printf '{"jsonrpc":"2.0","id":%%s,"result":%%s}\n' "$id" "$res"
}
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*)
      reply "$line" '{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}' ;;
    *'"session/new"'*)
      echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"turn_end"}}}'
      reply "$line" '{"sessionId":"sid-int"}' ;;
    *'"session/load"'*)
      echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"REPLAYED-HISTORY"}}}}'
      reply "$line" '{}' ;;
    *'"session/prompt"'*)
      echo "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"from-$tag\"}}}}"
      echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"turn_end"}}}'
      reply "$line" '{"stopReason":"end_turn"}' ;;
  esac
done
`)
	path := filepath.Join(dir, "adapter.sh")
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

type fakeLease struct {
	name    string
	srv     *server.Server
	ts      *httptest.Server
	backend client.Backend
	target  preflight.Target
	home    string
}

func newFakeLease(t *testing.T, name, root string) *fakeLease {
	t.Helper()
	home := filepath.Join(root, "home-"+name)
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := server.Config{
		// /tmp 也是允许的：ensureRemoteDir / env 文件苦作都跑在 /tmp。
		Name: name, Token: "tok", AllowedRoots: []string{root, "/tmp"},
		MaxJobs: 4, MaxSessions: 4, AllowSession: true,
		SessionDetachGrace: 30 * time.Second,
		// 测试里不要孤儿扫描噪音。
		OrphanScanInterval: -1,
		ChildHome:          home,
	}
	srv := server.New(cfg)
	ts := httptest.NewServer(srv.Handler())
	l := &fakeLease{name: name, srv: srv, ts: ts, home: home}
	l.backend = client.Backend{Name: name, URL: ts.URL, Token: "tok"}
	l.target = preflight.Target{
		Backend: l.backend,
		Lease:   sched.ColabLease{Backend: name},
		Reason:  name + " ok",
	}
	t.Cleanup(func() {
		srv.Close()
		ts.CloseClientConnections()
		ts.Close()
	})
	return l
}

// kill 模拟 runtime 被回收：销毁会话（连接 1006 关闭）+ 关掉监听（重拨失败）。
func (l *fakeLease) kill() {
	l.srv.Close()
	l.ts.CloseClientConnections()
	l.ts.Close()
}

func TestMigrationIntegrationDualLeases(t *testing.T) {
	t.Setenv("BRIDGE_SESSION_MIGRATE", "1")
	t.Setenv("BRIDGE_ABNORMAL_CLOSE_RETRIES", "0")
	t.Setenv("BRIDGE_SESSION_MIGRATE_RECHECK", "50ms")
	home := t.TempDir()
	t.Setenv("HOME", home)

	root := t.TempDir()
	leaseA := newFakeLease(t, "lease-a", root)
	leaseB := newFakeLease(t, "lease-b", root)

	local := filepath.Join(root, "local")
	remote := filepath.Join(root, "remote-work")
	if err := os.MkdirAll(local, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(local, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	adapter := adapterScript(t, root)

	tasksPath := filepath.Join(root, "tasks.jsonl")
	cfg := &acpConfig{
		trace: "t-migrate", tasksPath: tasksPath, agent: "pi",
		remoteCwd: remote, localCwd: local, estMB: 200,
	}
	f := &acpFlags{adapter: adapter, syncMode: "none", verbose: false}
	r := newAcpRunner(f, cfg, nil, nil, time.Time{}, nil)
	lg := &logRecorder{}
	r.logf = lg.logf

	out := &streamSink{}
	inR, inW := io.Pipe()
	r.setupIO(inR, out)
	r.opts = preflight.Options{NeedSession: true, Agent: "pi", EstMB: 200, RemoteOnly: true}
	// 迁移准入：测试里直接给 lease-b（线上走 preflight）。
	r.admitFn = func(preflight.Options) []preflight.Target {
		return []preflight.Target{leaseB.target}
	}

	done := make(chan struct{})
	var code int
	var fatal string
	go func() {
		defer close(done)
		code, fatal = r.runTargets([]preflight.Target{leaseA.target}, "")
	}()

	write := func(line string) {
		if _, err := io.WriteString(inW, line+"\n"); err != nil {
			t.Fatalf("写 stdin 失败: %v", err)
		}
	}

	// —— 1. 在 lease-a 上建会话 ——
	write(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}`)
	write(`{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"` + remote + `","mcpServers":[]}}`)
	if !out.waitFor(t, `"sessionId":"sid-int"`, 30*time.Second) {
		t.Fatalf("session/new 没有应答: %s", out.String())
	}

	// 控制面会话文件（真实链路里由 20s/turn_end 同步产出；这里预置，
	// 让迁移能把「这条会话的 transcript」推到新租约）。
	sid := "sid-int"
	syncer := r.currentSyncer()
	if syncer == nil {
		t.Fatal("没有同步器")
	}
	seed := filepath.Join(local, fmt.Sprintf("%d_%s.jsonl", time.Now().UnixMilli(), sid))
	content := "{\"type\":\"session\",\"id\":\"" + sid + "\",\"cwd\":\"" + remote + "\",\"timestamp\":\"2026-12-02T00:00:00Z\"}\n" +
		"{\"type\":\"message\",\"id\":\"m1\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n"
	if err := os.WriteFile(seed, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	syncer.mu.Lock()
	syncer.localPath = seed
	syncer.puller.LocalPath = seed
	syncer.mu.Unlock()

	write(`{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"` + sid + `","prompt":[{"type":"text","text":"one"}]}}`)
	if !out.waitFor(t, "from-home-lease-a", 30*time.Second) {
		t.Fatalf("lease-a 没有输出: %s", out.String())
	}
	// 首个 prompt 带来 sessionId，从这里开始持续同步。
	if !lg.waitFor(t, "SESSION-SYNC-START", 10*time.Second) {
		t.Fatalf("首个 prompt 后应启动持续同步: %v", lg.lines)
	}

	// —— 2. runtime 被回收 ——
	leaseA.kill()

	if !lg.waitFor(t, "MIGRATE-START", 20*time.Second) {
		t.Fatalf("传输死亡后应进入迁移: %v", lg.lines)
	}
	if !lg.waitFor(t, "MIGRATE-TAKEOVER-OK", 40*time.Second) {
		t.Fatalf("应在 lease-b 上 session/load 重建会话: %v", lg.lines)
	}
	if !lg.waitFor(t, "MIGRATE-SESSION-PUSH", 10*time.Second) {
		t.Fatalf("应先推会话文件: %v", lg.lines)
	}

	// 会话文件必须落在 lease-b 的 sessions 根下。
	pushed, err := findPushed(t, leaseB.home, sid)
	if err != nil {
		t.Fatalf("lease-b 上没有会话文件: %v", err)
	}
	if !strings.Contains(pushed, sid) {
		t.Fatalf("会话文件名不含 sid: %s", pushed)
	}

	// —— 3. 迁移后继续 ——
	write(`{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"` + sid + `","prompt":[{"type":"text","text":"two"}]}}`)
	if !out.waitFor(t, "from-home-lease-b", 20*time.Second) {
		t.Fatalf("迁移后应由 lease-b 继续输出: %s", out.String())
	}
	// 输出连续：迁移前的 lease-a 输出仍在同一条流里。
	if !strings.Contains(out.String(), "from-home-lease-a") {
		t.Fatalf("输出里丢了迁移前的内容: %s", out.String())
	}
	if out.waitFor(t, "REPLAYED-HISTORY", 300*time.Millisecond) {
		t.Fatalf("session/load 的历史回放不应推给 codeg: %s", out.String())
	}

	// —— 4. 收尾 ——
	// 关掉迁移开关再让 lease-b 死掉：此时应回到老语义（fatal），
	// runTargets 才能返回（否则会继续按 10 分钟预算找租约）。
	if err := os.Setenv("BRIDGE_SESSION_MIGRATE", "0"); err != nil {
		t.Fatal(err)
	}
	leaseB.srv.Close()
	leaseB.ts.CloseClientConnections()
	select {
	case <-done:
	case <-time.After(40 * time.Second):
		t.Fatalf("runTargets 没有结束: %v", lg.lines)
	}
	_ = code
	_ = fatal

	// 迁移事件必须进 sessionlog（可见性）。
	raw, err := os.ReadFile(filepath.Join(home, ".local", "state", "bridge", "sessions.jsonl"))
	if err == nil && !strings.Contains(string(raw), sessionlog.KindMigrate) {
		t.Fatalf("sessionlog 里没有迁移事件: %s", raw)
	}
}

// findPushed 在 lease 的 pi sessions 根下找 sid 对应的会话文件。
func findPushed(t *testing.T, home, sid string) (string, error) {
	t.Helper()
	root := filepath.Join(home, ".pi", "agent", "sessions")
	var found string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		_ = filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
			if err != nil || info == nil || info.IsDir() {
				return nil
			}
			if strings.Contains(filepath.Base(path), sid) && found == "" {
				found = path
			}
			return nil
		})
		if found != "" {
			return found, nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return "", fmt.Errorf("在 %s 下没找到 %s", root, sid)
}

// 确保 sessionfile 的远端根推断在本测试里不会污染真实 HOME。
func TestRemoteSessionsRootFromHealth(t *testing.T) {
	root := t.TempDir()
	lease := newFakeLease(t, "lease-h", root)
	c := client.New(lease.backend)
	got := remoteSessionsRoot(t.Context(), c)
	want := filepath.Join(lease.home, ".pi", "agent", "sessions")
	if got != want {
		t.Fatalf("remoteSessionsRoot = %q, want %q", got, want)
	}
	if sessionfile.RemoteSessionsRoot() == "" {
		t.Fatal("RemoteSessionsRoot 兜底不应为空")
	}
	_ = strings.TrimSpace("")
	_ = json.Marshal
}
