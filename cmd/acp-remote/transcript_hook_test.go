package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// mockSyncScript 写一个假的 claude-transcript-sync：把参数记到 callLog，
// 以 MOCK_EXIT 退出（默认 0）。
func mockSyncScript(t *testing.T, callLog string) string {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "claude-transcript-sync")
	script := "#!/bin/sh\necho \"$@\" >> \"$MOCK_CALL_LOG\"\nexit \"${MOCK_EXIT:-0}\"\n"
	if err := os.WriteFile(p, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BRIDGE_CLAUDE_TRANSCRIPT_SYNC", p)
	t.Setenv("MOCK_CALL_LOG", callLog)
	return p
}

func collectLogf() (func(string, ...any), *[]string) {
	var logs []string
	return func(f string, a ...any) { logs = append(logs, fmt.Sprintf(f, a...)) }, &logs
}

func readCalls(t *testing.T, callLog string) string {
	t.Helper()
	b, err := os.ReadFile(callLog)
	if err != nil {
		if os.IsNotExist(err) {
			return ""
		}
		t.Fatal(err)
	}
	return string(b)
}

func TestParseSessionNewResume(t *testing.T) {
	resume := `{"jsonrpc":"2.0","id":7,"method":"session/new","params":{"cwd":"/home/collin/acp-remote-verify","mode":"resume","sessionId":"sid-abc"}}`
	sid, cwd, ok := parseSessionNewResume([]byte(resume + "\n"))
	if !ok || sid != "sid-abc" || cwd != "/home/collin/acp-remote-verify" {
		t.Fatalf("resume 应解析出 sid/cwd：ok=%v sid=%q cwd=%q", ok, sid, cwd)
	}
	cases := map[string]string{
		"create 不拦截":   `{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/home/collin/x","mode":"create"}}`,
		"其它方法":         `{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"prompt":"hi"}}`,
		"resume 缺 sid": `{"jsonrpc":"2.0","id":3,"method":"session/new","params":{"cwd":"/home/collin/x","mode":"resume"}}`,
		"resume 缺 cwd": `{"jsonrpc":"2.0","id":4,"method":"session/new","params":{"mode":"resume","sessionId":"s"}}`,
		"无 params":     `{"jsonrpc":"2.0","id":5,"method":"session/new"}`,
		"非 JSON":       `not json at all`,
		"空行":           ``,
		"结果不是请求":       `{"jsonrpc":"2.0","id":6,"result":{"sessionId":"s"}}`,
	}
	for name, line := range cases {
		if _, _, ok := parseSessionNewResume([]byte(line)); ok {
			t.Fatalf("%s 应被忽略", name)
		}
	}
}

func TestClaudeTranscriptReadyMockScript(t *testing.T) {
	dir := t.TempDir()
	callLog := filepath.Join(dir, "calls.log")
	mockSyncScript(t, callLog)
	logf, logs := collectLogf()

	if !claudeTranscriptReady("sid-1", "/home/collin/x", logf) {
		t.Fatal("脚本 exit 0 应返回 true")
	}
	if got := readCalls(t, callLog); !strings.Contains(got, "push-session sid-1 /home/collin/x") {
		t.Fatalf("应调 push-session <sid> <cwd>：%q", got)
	}
	if joined := strings.Join(*logs, "\n"); !strings.Contains(joined, "WRAP-TRANSCRIPT-PUSH-OK sid=sid-1") {
		t.Fatalf("成功应记 WRAP-TRANSCRIPT-PUSH-OK：%q", joined)
	}

	// push 失败（脚本 exit 1）只返回 false，不抛错。
	t.Setenv("MOCK_EXIT", "1")
	*logs = (*logs)[:0]
	if claudeTranscriptReady("sid-2", "/home/collin/y", logf) {
		t.Fatal("脚本失败应返回 false")
	}
	if joined := strings.Join(*logs, "\n"); !strings.Contains(joined, "WRAP-TRANSCRIPT-PUSH-ERR sid=sid-2") {
		t.Fatalf("失败应记 WRAP-TRANSCRIPT-PUSH-ERR：%q", joined)
	}

	// 同步脚本不存在也只返回 false。
	t.Setenv("BRIDGE_CLAUDE_TRANSCRIPT_SYNC", filepath.Join(dir, "no-such-bin"))
	*logs = (*logs)[:0]
	if claudeTranscriptReady("sid-3", "/home/collin/z", logf) {
		t.Fatal("脚本缺失应返回 false")
	}
	if joined := strings.Join(*logs, "\n"); !strings.Contains(joined, "WRAP-TRANSCRIPT-SYNC-MISSING") {
		t.Fatalf("缺失应记 WRAP-TRANSCRIPT-SYNC-MISSING：%q", joined)
	}

	// 空 sid/cwd 不应调脚本。
	if claudeTranscriptReady("", "/home/collin/z", logf) || claudeTranscriptReady("sid-4", "", logf) {
		t.Fatal("空 sid/cwd 应直接返回 false")
	}
}

func TestTranscriptPushHook(t *testing.T) {
	dir := t.TempDir()
	callLog := filepath.Join(dir, "calls.log")
	mockSyncScript(t, callLog)
	logf, logs := collectLogf()
	hook := transcriptPushHook(logf)

	resume := `{"jsonrpc":"2.0","id":7,"method":"session/new","params":{"cwd":"/home/collin/acp-remote-verify","mode":"resume","sessionId":"sid-abc"}}`
	hook([]byte(resume + "\n"))
	if got := readCalls(t, callLog); !strings.Contains(got, "push-session sid-abc /home/collin/acp-remote-verify") {
		t.Fatalf("resume 行应触发 push：%q", got)
	}
	if joined := strings.Join(*logs, "\n"); !strings.Contains(joined, "ACP-TRANSCRIPT-PUSH-OK sid=sid-abc") {
		t.Fatalf("应记 ACP-TRANSCRIPT-PUSH-OK：%q", joined)
	}

	// create 与其它消息不触发 push。
	nBefore := len(strings.Split(strings.TrimSpace(readCalls(t, callLog)), "\n"))
	hook([]byte(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/home/collin/x","mode":"create"}}` + "\n"))
	hook([]byte(`{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"prompt":"hi"}}` + "\n"))
	hook([]byte("garbage line\n"))
	if got := readCalls(t, callLog); len(strings.Split(strings.TrimSpace(got), "\n")) != nBefore {
		t.Fatalf("非 resume 行不应触发 push：%q", got)
	}

	// push 失败时钩子只记 ERR，不 panic、不阻断。
	t.Setenv("MOCK_EXIT", "1")
	*logs = (*logs)[:0]
	hook([]byte(resume + "\n"))
	if joined := strings.Join(*logs, "\n"); !strings.Contains(joined, "ACP-TRANSCRIPT-PUSH-ERR sid=sid-abc") {
		t.Fatalf("失败应记 ACP-TRANSCRIPT-PUSH-ERR：%q", joined)
	}

	// session/new 到了但结构认不出时，留一条脱敏的 UNEXPECTED 记录。
	*logs = (*logs)[:0]
	hook([]byte(`{"jsonrpc":"2.0","id":9,"method":"session/new","params":{"mode":"resume"}}` + "\n"))
	if joined := strings.Join(*logs, "\n"); !strings.Contains(joined, "ACP-SESSION-NEW-UNEXPECTED") {
		t.Fatalf("应记 ACP-SESSION-NEW-UNEXPECTED：%q", joined)
	}
}
