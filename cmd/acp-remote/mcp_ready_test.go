package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/client"
)

const fakeInitOK = `{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake","version":"1"}}}` + "\n"

// fakeMCPExec 模拟执行端 stdio server（不依赖真实 MCP server）。
type fakeMCPExec struct {
	calls        int
	failCount    int
	failCode     int
	failErr      error
	out          string
	waitOnCancel bool
	canceled     bool
	requests     []client.ExecReq
}

func (f *fakeMCPExec) run(ctx context.Context, req client.ExecReq, onEvent func(client.Event)) (int, error) {
	f.calls++
	f.requests = append(f.requests, req)
	if f.failCount > 0 {
		f.failCount--
		return f.failCode, f.failErr
	}
	if f.out != "" {
		onEvent(client.Event{T: "out", D: base64.StdEncoding.EncodeToString([]byte(f.out))})
	}
	if f.waitOnCancel {
		<-ctx.Done()
		f.canceled = true
		return -1, ctx.Err()
	}
	return f.failCode, f.failErr
}

func testProbeCfg(run mcpExecFunc) mcpProbeConfig {
	return mcpProbeConfig{exec: run, cwd: "/work", timeout: 100 * time.Millisecond}
}

// 验收用例：initialize 第三次才就绪仍通过（2s、4s 节拍）。
func TestWaitMCPReadyThirdAttempt(t *testing.T) {
	fe := &fakeMCPExec{failCount: 2, failCode: 1, failErr: errors.New("not ready"), out: fakeInitOK, waitOnCancel: true}
	var sleeps []time.Duration
	cfg := testProbeCfg(fe.run)
	cfg.sleep = func(d time.Duration) { sleeps = append(sleeps, d) }
	logf, logs := collectLogf()
	cfg.logf = logf

	servers := []mcpServerConfig{{Name: "linuxdo", Command: "/work/bin/linuxdo-mcp"}}
	if err := waitMCPReady(context.Background(), servers, cfg); err != nil {
		t.Fatalf("第三次应就绪：%v", err)
	}
	if fe.calls != 3 {
		t.Fatalf("应探活 3 次，实际 %d", fe.calls)
	}
	if len(sleeps) != 2 || sleeps[0] != 2*time.Second || sleeps[1] != 4*time.Second {
		t.Fatalf("重试节拍应为 2s、4s：%v", sleeps)
	}
	if !strings.Contains(strings.Join(*logs, "\n"), `MCP-READY-OK server="linuxdo"`) {
		t.Fatalf("应记就绪日志：%v", *logs)
	}
}

// 验收用例：6 秒内未就绪报明确错（含 server 名与失败步骤）。
func TestWaitMCPReadyTimeoutError(t *testing.T) {
	fe := &fakeMCPExec{failCount: 100, failCode: 124}
	var sleeps []time.Duration
	cfg := testProbeCfg(fe.run)
	cfg.sleep = func(d time.Duration) { sleeps = append(sleeps, d) }
	servers := []mcpServerConfig{{Name: "linuxdo", Command: "/work/bin/linuxdo-mcp"}}

	err := waitMCPReady(context.Background(), servers, cfg)
	if err == nil {
		t.Fatal("应报错")
	}
	msg := err.Error()
	if !strings.Contains(msg, "linuxdo") || !strings.Contains(msg, "step=initialize") {
		t.Fatalf("错误应含 server 名与步骤：%v", err)
	}
	if fe.calls != 3 {
		t.Fatalf("应探活 3 次，实际 %d", fe.calls)
	}
	var total time.Duration
	for _, d := range sleeps {
		total += d
	}
	if len(sleeps) != 2 || total != 6*time.Second {
		t.Fatalf("重试等待应共 6s：%v", sleeps)
	}
}

func TestProbeInitializeHandshake(t *testing.T) {
	// 先来一条无关通知，再来 initialize result。
	fe := &fakeMCPExec{
		out:          `{"jsonrpc":"2.0","method":"notifications/progress"}` + "\n" + fakeInitOK,
		waitOnCancel: true,
	}
	srv := mcpServerConfig{Name: "linuxdo", Command: "/work/bin/linuxdo-mcp", Args: []string{"--root", "/work"}, Env: map[string]string{"A": "b"}, Cwd: "/work/proj"}
	if err := probeMCPInitialize(context.Background(), fe.run, srv, "/work", time.Second); err != nil {
		t.Fatalf("握手应成功：%v", err)
	}
	req := fe.requests[0]
	if req.Argv[0] != "/work/bin/linuxdo-mcp" || req.Argv[1] != "--root" {
		t.Fatalf("argv 不对：%v", req.Argv)
	}
	if req.Cwd != "/work/proj" || req.Env["A"] != "b" {
		t.Fatalf("cwd/env 未透传：%+v", req)
	}
	if !strings.Contains(req.Stdin, `"method":"initialize"`) {
		t.Fatalf("stdin 应为 initialize：%q", req.Stdin)
	}
	if !fe.canceled {
		t.Fatal("握手成功后应取消 exec（不留进程）")
	}
}

func TestProbeInitializeCwdFallback(t *testing.T) {
	fe := &fakeMCPExec{out: fakeInitOK, waitOnCancel: true}
	srv := mcpServerConfig{Name: "x", Command: "/work/bin/x"}
	if err := probeMCPInitialize(context.Background(), fe.run, srv, "/work/session", time.Second); err != nil {
		t.Fatalf("应成功：%v", err)
	}
	if fe.requests[0].Cwd != "/work/session" {
		t.Fatalf("空 cwd 应回退会话目录：%q", fe.requests[0].Cwd)
	}
}

func TestProbeInitializeErrorResponse(t *testing.T) {
	fe := &fakeMCPExec{
		out:          `{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"boom"}}` + "\n",
		waitOnCancel: true,
	}
	srv := mcpServerConfig{Name: "bad", Command: "/work/bin/bad"}
	err := probeMCPInitialize(context.Background(), fe.run, srv, "/work", time.Second)
	if err == nil {
		t.Fatal("error 响应应报错")
	}
	if !strings.Contains(err.Error(), `"bad"`) || !strings.Contains(err.Error(), "step=response") || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("错误应含 server/步骤/原因：%v", err)
	}
}

func TestProbeInitializeNoResponse(t *testing.T) {
	fe := &fakeMCPExec{failCount: 1, failCode: 124}
	srv := mcpServerConfig{Name: "slow", Command: "/work/bin/slow"}
	err := probeMCPInitialize(context.Background(), fe.run, srv, "/work", 50*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "step=initialize") || !strings.Contains(err.Error(), "slow") {
		t.Fatalf("超时应报 step=initialize：%v", err)
	}
}

func TestProbeInitializeStartError(t *testing.T) {
	fe := &fakeMCPExec{failCount: 1, failCode: -1, failErr: errors.New("dial fail")}
	srv := mcpServerConfig{Name: "dead", Command: "/work/bin/dead"}
	err := probeMCPInitialize(context.Background(), fe.run, srv, "/work", 50*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "step=start") || !strings.Contains(err.Error(), "dial fail") {
		t.Fatalf("启动失败应报 step=start：%v", err)
	}
}

func TestProbeEmptyCommand(t *testing.T) {
	err := probeMCPInitialize(context.Background(), (&fakeMCPExec{}).run, mcpServerConfig{Name: "cfg"}, "/work", time.Second)
	if err == nil || !strings.Contains(err.Error(), "step=config") {
		t.Fatalf("空 command 应报 step=config：%v", err)
	}
}

func TestProbeableMCPServersSkipsBridgeWrapper(t *testing.T) {
	servers := []mcpServerConfig{
		{Name: "codeg-mcp", Command: "/work/.bridge/bin/codeg-mcp"},
		{Name: "linuxdo", Command: "/work/.local/bin/linuxdo-mcp"},
		{Name: "canonical", Command: "/custom/wrapper"},
	}
	probe, skipped := probeableMCPServers(servers, "/custom/wrapper")
	if len(probe) != 1 || probe[0].Name != "linuxdo" {
		t.Fatalf("只应探原生 server：%+v", probe)
	}
	if len(skipped) != 2 {
		t.Fatalf("应跳过两个 bridge wrapper：%+v", skipped)
	}
	if !isBridgeWrapper("codeg-mcp") || !isBridgeWrapper("/usr/local/bin/codeg-mcp") {
		t.Fatal("basename codeg-mcp 应识别为 wrapper")
	}
	if isBridgeWrapper("/work/.local/bin/linuxdo-mcp") {
		t.Fatal("原生 server 不应识别为 wrapper")
	}
}

func TestWaitMCPReadyNoServers(t *testing.T) {
	if err := waitMCPReady(context.Background(), nil, mcpProbeConfig{}); err != nil {
		t.Fatalf("无 server 应直接通过：%v", err)
	}
}

func TestMCPReadyGateDisabledAndNoClient(t *testing.T) {
	line := []byte(`{"jsonrpc":"2.0","id":7,"method":"session/new","params":{"mcpServers":[{"name":"x","command":"/work/bin/x"}]}}`)
	logf, logs := collectLogf()
	r := &acpRunner{cfg: &acpConfig{remoteCwd: "/work"}, logf: logf}

	t.Setenv(mcpReadyGateEnv, "off")
	if err := r.mcpReadyGate(line); err != nil {
		t.Fatalf("关闭门后应放行：%v", err)
	}

	t.Setenv(mcpReadyGateEnv, "")
	if err := r.mcpReadyGate(line); err != nil {
		t.Fatalf("无活动执行端应放行：%v", err)
	}
	if !strings.Contains(strings.Join(*logs, "\n"), "MCP-READY-SKIP") {
		t.Fatalf("应记跳过日志：%v", *logs)
	}
	if err := r.mcpReadyGate([]byte(`{"method":"session/new","params":{}}`)); err != nil {
		t.Fatalf("无 mcpServers 应放行：%v", err)
	}
}

func TestRejectSessionNewErrorResponse(t *testing.T) {
	var buf bytes.Buffer
	r := &acpRunner{cfg: &acpConfig{trace: "t1"}, rawOutWriter: &buf}
	line := []byte(`{"jsonrpc":"2.0","id":7,"method":"session/new","params":{"mcpServers":[]}}`)
	cause := &mcpProbeError{Server: "linuxdo", Step: "initialize", Err: errors.New("boom")}
	r.rejectSessionNew(line, cause)

	var resp struct {
		JSONRPC string `json:"jsonrpc"`
		ID      int    `json:"id"`
		Error   struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(buf.Bytes(), &resp); err != nil {
		t.Fatalf("错误响应不是合法 JSON：%v\n%s", err, buf.String())
	}
	if resp.JSONRPC != "2.0" || resp.ID != 7 {
		t.Fatalf("id/版本不对：%+v", resp)
	}
	if !strings.Contains(resp.Error.Message, "linuxdo") || !strings.Contains(resp.Error.Message, "step=initialize") {
		t.Fatalf("错误消息应含 server 与步骤：%q", resp.Error.Message)
	}
}
