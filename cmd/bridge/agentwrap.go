// claude wrapper：让 codeg 的 claude-agent-acp 在启动 claude CLI 之前先问
// 一次调度器。本地名额未满 → 本地跑（保留 codeg host tools 的 MCP 配置）；
// 本地满 → 把 CLI 放到执行端（自主模式，剥掉本地 MCP）。
//
// 它是 CLAUDE_CODE_EXECUTABLE 的落点。任何调度器/配置错误都 fail-open：
// 直接本地执行原始参数，绝不因为“调度失败”让 claude 会话起不来。
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/stickland1101/bridge/internal/placement"
	"github.com/stickland1101/bridge/internal/sched"
)

func cmdAgentWrap(args []string) {
	logf := newLogger()
	defer logf.Close()
	cwd, _ := os.Getwd()
	if len(args) > 0 && args[0] == "--" {
		args = args[1:]
	}
	real := claudeLocalBin()
	logf.Printf("WRAP-IN cwd=%s argv_len=%d real=%s", cwd, len(args), real)

	// codeg 的 auth/version 预检不是会话：不占名额，直接本地。
	if isClaudePreflight(args) {
		code := runClaudeLocal(logf, real, args, nil)
		os.Exit(code)
	}

	policy, mgr := loadSchedPolicy(logf)
	sid := sessionIDFromArgs(args)
	key := schedSessionKey("", args, cwd)
	pl, _ := placement.Load(placement.DefaultPath())
	pin := ""
	if _, p, ok := pl.Lookup(sid, cwd); ok {
		pin = p.Backend
	}
	rt := mustRouter(defaultConfigPath())
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	resumed := hasResumeFlag(args)
	remoteOK := remoteCapable(ctx, rt, "claude")
	// 恢复会话依赖执行端有同一份 transcript。当前还没做 claude transcript
	// 同步，所以默认只让“新会话”去远端；需要时可显式打开。
	if resumed && envOr("BRIDGE_CLAUDE_ALLOW_RESUME_REMOTE", "0") != "1" {
		remoteOK = false
	}
	estRemote := policy.RemoteCost("claude")
	logf.Printf("WRAP-CAPS resumed=%v remote_ok=%v", resumed, remoteOK)

	decide := func() (sched.Decision, error) {
		return mgr.Decide(sched.Request{
			Key:           key,
			Agent:         "claude",
			Cwd:           cwd,
			Pin:           pin,
			RemoteCapable: remoteOK,
			Resume:        resumed,
			Candidates:    buildSchedCandidates(ctx, rt, "claude"),
			EstRemoteMB:   estRemote,
		})
	}
	dec, err := decide()
	if err != nil {
		logf.Printf("WRAP-SCHED-ERR %v（fail-open 本地）", err)
		os.Exit(runClaudeLocal(logf, real, args, nil))
	}
	logf.Printf("WRAP-DECISION mode=%s backend=%s reason=%q predicted=%s/%s headroom=%dMB cli=%d adapters=%d",
		dec.Mode, dec.Backend, dec.Reason, dec.PredictedMode, dec.PredictedBackend,
		dec.LocalHeadroomMB, dec.LocalCLICount, dec.LocalAdapters)

	if policy.Mode != sched.ModeEnforce {
		// observe/off：不改行为，本地执行（与接入前一致）。
		os.Exit(runClaudeLocal(logf, real, args, nil))
	}

	// 本地满时排队等一下，给“另一个会话刚结束”留窗口。
	deadline := time.Now().Add(mgr.QueueWait())
	for dec.Mode == sched.DecisionQueue && time.Now().Before(deadline) {
		time.Sleep(time.Second)
		dec, err = decide()
		if err != nil {
			break
		}
	}

	switch dec.Mode {
	case sched.DecisionLocal:
		logf.Printf("WRAP-LOCAL reason=%q（保留 MCP/host tools）", dec.Reason)
		os.Exit(runClaudeLocal(logf, real, args, nil))

	case sched.DecisionRemote:
		remoteBin := envOr("BRIDGE_CLAUDE_REMOTE", "/opt/bridge/bin/claude")
		remoteArgs, mode := remoteArgsFor(policy, args, logf)
		logf.Printf("WRAP-REMOTE backend=%s remote_bin=%s mode=%s mcp=%v reason=%q",
			dec.Backend, remoteBin, mode, hadMCP(remoteArgs), dec.Reason)
		// 透明模式下 argv 里的 MCP 已经被改写成执行端 relay；如果远端没接上
		// 又回落本地，本地会去执行一个不存在的 /opt/bridge/bin/codeg-mcp-relay。
		// 所以透明模式禁止回落（宁可明确失败）；自主模式可以本地重跑。
		fallback := "1"
		if mode == "transparent" {
			fallback = "0"
		}
		env := append(os.Environ(),
			"BRIDGE_AGENT=claude",
			"BRIDGE_REMOTE_BIN="+remoteBin,
			"BRIDGE_LOCAL_BIN="+real,
			"BRIDGE_FALLBACK="+fallback,
			"BRIDGE_FORCE_BACKEND="+dec.Backend,
		)
		argv := append([]string{"bridge", "shim", "--"}, remoteArgs...)
		if exe, eerr := os.Executable(); eerr == nil {
			argv[0] = exe
		} else {
			argv[0] = "/home/collin/.local/bin/bridge"
		}
		if eerr := syscall.Exec(argv[0], argv, env); eerr != nil {
			logf.Printf("WRAP-REMOTE-EXEC-ERR %v（fail-open 本地）", eerr)
			os.Exit(runClaudeLocal(logf, real, args, nil))
		}

	case sched.DecisionQueue:
		msg := fmt.Sprintf("本地 claude 名额已满，执行端也不可用（%s）。请结束一个本地 claude 会话，或把该会话拖到执行端后重试。", dec.Reason)
		logf.Printf("WRAP-QUEUE-TIMEOUT %s", msg)
		fmt.Fprintln(os.Stderr, msg)
		os.Exit(1)

	case sched.DecisionFail:
		msg := fmt.Sprintf("放置规则要求的目标后端不可用（%s）。", dec.Reason)
		logf.Printf("WRAP-FAIL %s", msg)
		fmt.Fprintln(os.Stderr, msg)
		os.Exit(1)

	default:
		os.Exit(runClaudeLocal(logf, real, args, nil))
	}
}

// isClaudePreflight 判断是否是 codeg 的启动预检：不占会话名额。
func isClaudePreflight(args []string) bool {
	if len(args) == 0 {
		return false
	}
	if args[0] == "--version" || args[0] == "-v" || args[0] == "version" {
		return true
	}
	if len(args) >= 2 && args[0] == "auth" && args[1] == "status" {
		return true
	}
	return false
}

// claudeLocalBin 找控制面上的真 claude。优先显式环境变量，其次安装路径。
func claudeLocalBin() string {
	for _, k := range []string{"BRIDGE_LOCAL_BIN", "BRIDGE_CLAUDE_REAL"} {
		if v := os.Getenv(k); v != "" {
			return v
		}
	}
	candidates := []string{
		"/usr/local/bin/claude-real",
		"/opt/bridge/bin/claude-real",
		"/home/collin/.codeg/npm-global/lib/node_modules/@agentclientprotocol/claude-agent-acp/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude",
	}
	for _, p := range candidates {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	if p, err := exec.LookPath("claude-real"); err == nil {
		return p
	}
	if p, err := exec.LookPath("claude"); err == nil {
		return p
	}
	return "claude"
}

// runClaudeLocal 本地执行并等它结束；返回退出码。
func runClaudeLocal(logf *logger, bin string, args []string, env []string) int {
	cmd := exec.Command(bin, args...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if len(env) > 0 {
		cmd.Env = append(os.Environ(), env...)
	}
	if err := cmd.Start(); err != nil {
		logf.Printf("LOCAL-START-ERR bin=%s err=%v", bin, err)
		fmt.Fprintln(os.Stderr, "claude 启动失败:", err)
		return 127
	}
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	defer signal.Stop(sigCh)
	go func() {
		for sig := range sigCh {
			_ = cmd.Process.Signal(sig)
		}
	}()
	err := cmd.Wait()
	if err == nil {
		return 0
	}
	if ee, ok := err.(*exec.ExitError); ok {
		if ws, ok := ee.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			return 128 + int(ws.Signal())
		}
		return ee.ExitCode()
	}
	logf.Printf("LOCAL-WAIT-ERR %v", err)
	return 127
}

// hadMCP 仅用于日志，不记录内容（里面有 codeg 的 token）。
func hadMCP(args []string) bool {
	for _, a := range args {
		if a == "--mcp-config" || strings.HasPrefix(a, "--mcp-config=") {
			return true
		}
	}
	return false
}

// stripRemoteLocalPaths 为自主远端模式剥掉只在本机有意义的参数：
//   - --mcp-config：里面是本地 UDS + token，远端连不上；剥掉后 claude 用自带工具。
//
// 其余参数（--session-id/--permission-mode/--setting-sources）保留。
func stripRemoteLocalPaths(args []string) []string {
	out := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--mcp-config":
			if i+1 < len(args) {
				i++
			}
			continue
		case strings.HasPrefix(a, "--mcp-config="):
			continue
		case a == "--strict-mcp-config":
			continue
		}
		out = append(out, a)
	}
	return out
}

// remoteArgsFor 决定远端 claude 的 MCP 策略：
//   - transparent：保留 --mcp-config，把 codeg-mcp 换成执行端的 relay 客户端，
//     host tools 仍在控制面执行；要求 offload-keepalive 正在跑。
//   - autonomous：剥掉 MCP，远端 claude 用自己的工具在远端工作区跑。
func remoteArgsFor(policy sched.Policy, args []string, logf *logger) ([]string, string) {
	ap := policy.Agents[sched.Class("claude")]
	if ap.RemoteMode == "transparent" {
		if !mcpRelayAlive() {
			logf.Printf("WRAP-MCP-RELAY-DOWN 透明模式不可用，退回 autonomous")
			return stripRemoteLocalPaths(args), "autonomous(relay-down)"
		}
		if !hadMCP(args) {
			return args, "transparent(no-mcp)"
		}
		relay := envOr("BRIDGE_CLAUDE_MCP_RELAY", "/opt/bridge/bin/codeg-mcp-relay")
		return rewriteMCP(args, relay), "transparent"
	}
	return stripRemoteLocalPaths(args), "autonomous"
}

// mcpRelayAlive 检查控制面的 codeg-mcp-relay 与 SSH -R 隧道进程是否都在。
// offload-keepalive.sh 用这两个 pidfile 维护它们。
func mcpRelayAlive() bool {
	home, err := os.UserHomeDir()
	if err != nil {
		return false
	}
	state := filepath.Join(home, ".local", "state", "bridge")
	for _, name := range []string{"mcp-relay.pid", "mcp-tunnel.pid"} {
		raw, err := os.ReadFile(filepath.Join(state, name))
		if err != nil {
			return false
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err != nil || pid <= 0 {
			return false
		}
		if _, err := os.Stat(filepath.Join("/proc", strconv.Itoa(pid))); err != nil {
			return false
		}
	}
	return true
}

// rewriteMCP 把 --mcp-config 里 command 为 codeg-mcp 的 server 换成 relay 客户端。
// 只处理内联 JSON（codeg 的 adapter 就是这么传的）；路径形式原样保留。
func rewriteMCP(args []string, relay string) []string {
	out := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--mcp-config":
			out = append(out, a)
			if i+1 < len(args) {
				out = append(out, rewriteMCPJSON(args[i+1], relay))
				i++
			}
		case strings.HasPrefix(a, "--mcp-config="):
			v := strings.TrimPrefix(a, "--mcp-config=")
			out = append(out, "--mcp-config="+rewriteMCPJSON(v, relay))
		default:
			out = append(out, a)
		}
	}
	return out
}

func rewriteMCPJSON(raw, relay string) string {
	if !strings.HasPrefix(strings.TrimSpace(raw), "{") {
		return raw // 文件路径：远端读不到，保持原样由上层日志暴露
	}
	var root map[string]any
	if err := json.Unmarshal([]byte(raw), &root); err != nil {
		return raw
	}
	servers, _ := root["mcpServers"].(map[string]any)
	changed := false
	for _, v := range servers {
		s, _ := v.(map[string]any)
		cmd, _ := s["command"].(string)
		if filepath.Base(cmd) == "codeg-mcp" {
			s["command"] = relay
			changed = true
		}
	}
	if !changed {
		return raw
	}
	b, err := json.Marshal(root)
	if err != nil {
		return raw
	}
	return string(b)
}

// isClaudeWrapperName 判断 argv[0] 是否是我们给 CLAUDE_CODE_EXECUTABLE 用的名字。
func isClaudeWrapperName(p string) bool {
	b := filepath.Base(p)
	return b == "claude-bridge" || b == "claude-wrapper" || b == "claude-sched"
}

func hasResumeFlag(args []string) bool {
	for _, a := range args {
		if a == "--resume" || strings.HasPrefix(a, "--resume=") {
			return true
		}
	}
	return false
}
