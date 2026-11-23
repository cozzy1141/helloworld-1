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
	"github.com/stickland1101/bridge/internal/procutil"
	"github.com/stickland1101/bridge/internal/router"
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
	rt, rerr := router.Load(defaultConfigPath())
	if rerr != nil {
		// 与 shim 一致：配置坏了也绝不拦会话。
		logf.Printf("WRAP-CONFIG-ERR %v（fail-open 本地）", rerr)
		os.Exit(runClaudeLocal(logf, real, args, nil))
	}
	resumed := isResumeInvocation(args)
	continued := isContinueInvocation(args)
	if continued && sid != "" {
		resumed = true
	}
	canRemote := remoteCapable(context.Background(), rt, "claude")
	remoteOK := canRemote
	ignoreAffinity := false
	affinityMode := false
	// remoteOnly：本地没有这条会话的 transcript，上下文只存在于某个执行端。
	// 这类会话只能在执行端恢复，任何"本地兜底"都是必然失败。
	remoteOnly := resumed && sid != "" && !claudeTranscriptLocal(sid)
	aff, hasAff := mgr.AffinityFor(key)
	if continued && !resumed {
		// -c/--continue 解析不出稳定 sid，执行端不可能有对应 transcript。
		// 本地恢复；且按普通会话的名额规则，不走 resume 的内存豁免。
		remoteOK = false
		ignoreAffinity = hasAff
	}
	if resumed {
		// 恢复 claude 需要执行端有同一份 transcript。默认（affinity 模式）只在
		// 这条会话确实在远端跑过、且本地 transcript 能推到执行端时才远端恢复；
		// BRIDGE_CLAUDE_ALLOW_RESUME_REMOTE=1 显式放开，=0 强制本地。
		// off/observe/显式 pin local 时绝不碰执行端（observe 是只读预测）。
		keepLocal := func(reason string) {
			// 必须打日志：这条分支决定"这个会话能不能上执行端"，静默关闭会让人
			// 在日志里只看到 remote_capable=false，误以为是后端挂了。
			logf.Printf("WRAP-RESUME-LOCAL reason=%q sid=%s", reason, sid)
			remoteOK = false
			ignoreAffinity = hasAff
			// transcript 没就绪时，远端 pin 只会让 claude 上去 code=1 退出；
			// 改为本地恢复，并明确记录这次 pin 被临时压过。
			if pin != "" && pin != placement.BackendLocal {
				logf.Printf("WRAP-AFFINITY-PIN-OVERRIDE pin=%s -> local（%s）", pin, reason)
				pin = placement.BackendLocal
			}
		}
		if policy.Mode != sched.ModeEnforce || pin == placement.BackendLocal {
			keepLocal("off/observe 或 pin local")
		} else {
			switch strings.ToLower(strings.TrimSpace(envOr("BRIDGE_CLAUDE_ALLOW_RESUME_REMOTE", "affinity"))) {
			case "1", "true", "yes":
				// 保留原有显式放开语义。
			case "0", "false", "no":
				keepLocal("ALLOW_RESUME_REMOTE=0")
			default:
				affinityMode = true
				if !canRemote || sid == "" {
					keepLocal("没有可用的执行端")
				} else if remoteOnly {
					// 本地没有这份 transcript，它只可能在执行端（会话首次就跑在远端）。
					// 这种会话"本地恢复"是必死路径：claude 只会报
					// No conversation found with session ID，看起来像上下文丢了。
					// 因此反过来——本地没有，就必须在执行端恢复。
					remoteOK = true
					if hasAff && aff.Backend != placement.BackendLocal {
						if pin != "" && pin != aff.Backend {
							logf.Printf("WRAP-AFFINITY-PIN-OVERRIDE pin=%s -> %s（transcript 只在执行端）", pin, aff.Backend)
						}
						pin = aff.Backend
					}
					logf.Printf("WRAP-AFFINITY backend=%s sid=%s transcript=remote-only（只能在执行端恢复）",
						affLabel(aff, hasAff), sid)
					if pin == "" {
						// 首次就跑在远端的新会话按 cwd 记亲和；取它当恢复目标。
						// 用 placement.Lookup 拿键（它做了 Abs/Clean 归一化），
						// 不自己拼 "cwd:" 前缀，避免格式不一致导致查不到亲和。
						if ca, ok := mgr.RecordedBackend(cwdRuleKey(pl, cwd)); ok && ca.Backend != "" &&
							ca.Backend != placement.BackendLocal {
							pin, aff, hasAff = ca.Backend, ca, true
							logf.Printf("WRAP-AFFINITY-FROM-CWD backend=%s（sid 无亲和，按 cwd 亲和恢复）", ca.Backend)
						} else if bs := configuredBackends(rt); len(bs) == 1 {
							pin = bs[0]
							logf.Printf("WRAP-AFFINITY-SOLE-BACKEND backend=%s（只有一个执行端）", pin)
						} else {
							// 多执行端且无亲和：推不出 transcript 在哪台，只能让调度器挑。
							logf.Printf("WRAP-AFFINITY-UNKNOWN 多执行端且无亲和，按调度结果恢复（可能落到没有 transcript 的机器）")
						}
					}
				} else if !hasAff || aff.Backend == placement.BackendLocal {
					keepLocal("没有可用的远端 affinity")
				} else if len(configuredBackends(rt)) > 1 {
					// transcript 同步脚本只有一个目标 host；多执行端时无法确认
					// affinity 指向的那台拿到了 transcript。
					keepLocal("多执行端下 transcript 无法定向推送")
				} else if claudeTranscriptReady(sid, cwd, logf) {
					remoteOK = true
					// transcript 只推到了 affinity 后端；用硬 pin 把决策锁在它上面，
					// 避免用户 pin/排序把 resume 送到没有 transcript 的机器。
					if pin != "" && pin != aff.Backend {
						logf.Printf("WRAP-AFFINITY-PIN-OVERRIDE pin=%s -> %s（transcript 在该后端）", pin, aff.Backend)
					}
					pin = aff.Backend
					logf.Printf("WRAP-AFFINITY backend=%s sid=%s transcript=ready", aff.Backend, sid)
				} else {
					keepLocal("transcript 不可用")
					ignoreAffinity = true
					logf.Printf("WRAP-AFFINITY backend=%s sid=%s transcript=unavailable（本地恢复）", aff.Backend, sid)
				}
			}
		}
	}
	estRemote := policy.RemoteCost("claude")
	logf.Printf("WRAP-CAPS resumed=%v continued=%v remote_ok=%v affinity=%v", resumed, continued, remoteOK, hasAff)

	decide := func(ignore bool) (sched.Decision, error) {
		// 每次决策单独取 ctx：transcript push 与排队重试都不能把健康探测的
		// context 耗到失效（否则健康的后端会被误判为离线）。
		dctx, dcancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer dcancel()
		return mgr.Decide(sched.Request{
			Key:                key,
			Agent:              "claude",
			Cwd:                cwd,
			Pin:                pin,
			RemoteCapable:      remoteOK,
			Resume:             resumed,
			IgnoreAffinity:     ignore || ignoreAffinity,
			Candidates:         buildSchedCandidates(dctx, rt, "claude"),
			ConfiguredBackends: configuredBackends(rt),
			EstRemoteMB:        estRemote,
		})
	}
	// transcript 只推给了 affinity 指向的那个执行端（脚本当前是单 host）。
	// 正常情况下 pin 已经锁在 aff.Backend；这里只是最后一道保险。
	var (
		dec sched.Decision
		err error
	)
	dec, err = decide(false)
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
	if dec.Mode == sched.DecisionRemote && dec.Backend != "" {
		// 记住这个目录上次跑在哪台：claude 新会话启动前拿不到 sid，
		// 没有这条记录，日后 --resume 就无从知道 transcript 在哪。
		if k := cwdRuleKey(pl, cwd); k != "" {
			if err := mgr.RememberBackend(k, dec.Backend); err != nil {
				logf.Printf("WRAP-AFFINITY-WRITE-ERR key=%s backend=%s err=%v", k, dec.Backend, err)
			} else {
				logf.Printf("WRAP-AFFINITY-WRITE key=%s backend=%s", k, dec.Backend)
			}
		}
	}
	if affinityMode && hasAff && dec.Mode == sched.DecisionRemote && dec.Backend != aff.Backend {
		// 理论不可达（pin 已锁住）；万一发生，绝不把 resume 送到没有 transcript 的机器。
		logf.Printf("WRAP-AFFINITY-MISMATCH want=%s got=%s（本地恢复）", aff.Backend, dec.Backend)
		_ = mgr.RememberBackend(key, aff.Backend)
		os.Exit(runClaudeLocal(logf, real, args, nil))
	}
	// remoteOnly 会话一旦"改本地恢复"，claude 只会报 No conversation found——
	// 用户看到的是"上下文丢了"，实际只是执行端此刻不可用（内存/离线）。
	if affinityMode && dec.Mode == sched.DecisionFail && strings.Contains(dec.Reason, "pin backend") && remoteOnly {
		// 等它：给队列同样的等待窗口，而不是立刻换地方。
		deadline := time.Now().Add(mgr.WaitFor(sched.Decision{Mode: sched.DecisionQueue}))
		for dec.Mode == sched.DecisionFail && time.Now().Before(deadline) {
			time.Sleep(time.Second)
			if dec, err = decide(false); err != nil {
				break
			}
		}
		if err != nil || dec.Mode == sched.DecisionFail {
			logf.Printf("WRAP-RESUME-REMOTE-ONLY backend=%s sid=%s（%s，本地无 transcript）", aff.Backend, sid, dec.Reason)
			fmt.Fprintf(os.Stderr, "会话 %s 的上下文只存在于执行端 %s，它当前不可用（%s）。\n"+
				"请稍后重试，或恢复该执行端；如需放弃上下文，用 bridge sched forget %s 后新开一个会话。\n",
				sid, affLabel(aff, hasAff), dec.Reason, key)
			os.Exit(1)
		}
	}
	if affinityMode && dec.Mode == sched.DecisionFail && strings.Contains(dec.Reason, "pin backend") {
		// 硬 pin 到 affinity 后端时后端离线/满了：resume 改为本地，不换机器。
		logf.Printf("WRAP-AFFINITY-UNAVAILABLE backend=%s（%s）-> 本地恢复", aff.Backend, dec.Reason)
		pin = placement.BackendLocal
		dec, err = decide(false)
		if err != nil {
			logf.Printf("WRAP-SCHED-ERR %v（fail-open 本地）", err)
			os.Exit(runClaudeLocal(logf, real, args, nil))
		}
	}

	// 本地满时排队等一下，给“另一个会话刚结束”留窗口。
	deadline := time.Now().Add(mgr.WaitFor(dec))
	for dec.Mode == sched.DecisionQueue && time.Now().Before(deadline) {
		time.Sleep(time.Second)
		dec, err = decide(false)
		if err != nil {
			break
		}
	}
	// 软 affinity：执行端等不到就回本地，不把会话卡死；strict=true 时保持
	// “明确失败也不悄悄换地方”。affinity 模式下绝不换到另一个执行端——
	// 那里没有这份 transcript。
	if err == nil && dec.Mode == sched.DecisionQueue && !policy.Affinity.IsStrict() {
		if affinityMode && remoteOnly {
			// 本地没有 transcript，回落本地等于放弃这条会话（claude 会报
			// No conversation found）。宁可明确失败，也不要给出"数据没了"的假象。
			logf.Printf("WRAP-RESUME-REMOTE-ONLY backend=%s sid=%s 本地无 transcript，拒绝本地恢复", aff.Backend, sid)
			fmt.Fprintf(os.Stderr, "会话 %s 的上下文只存在于执行端 %s，它当前不可用（%s）。\n"+
				"请恢复该执行端后重试；如需放弃上下文，用 bridge sched forget %s 后新开会话。\n",
				sid, aff.Backend, dec.Reason, key)
			os.Exit(1)
		}
		if affinityMode && resumed && hasAff {
			logf.Printf("WRAP-AFFINITY-FALLBACK local（只有 %s 有 transcript）", aff.Backend)
			pin = placement.BackendLocal
			dec, err = decide(false)
			if err != nil {
				logf.Printf("WRAP-SCHED-ERR %v（fail-open 本地）", err)
				os.Exit(runClaudeLocal(logf, real, args, nil))
			}
		} else if alt, aerr := decide(true); aerr == nil && alt.Mode != sched.DecisionQueue {
			logf.Printf("WRAP-AFFINITY-FALLBACK reason=%q -> %s/%s", dec.Reason, alt.Mode, alt.Backend)
			dec = alt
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
		// 透明模式下 argv 里的 MCP 已经被改写成执行端 relay；如果远端在"起进程"
		// 阶段就失败（start_failed / 后端缺可执行文件）又回落本地，本地会去执行
		// 一个不存在的 /opt/bridge/bin/codeg-mcp-relay。
		//
		// 但"远端坏了就把整条 ACP 会话打死"代价太大：原始 argv 就在手上，原样
		// 带过去就能本地重跑。只有序列化失败时才退回旧的"禁止回落"语义。
		fallback := "1"
		var extra []string
		if mode == "transparent" {
			if b, jerr := json.Marshal(args); jerr == nil {
				extra = append(extra, "BRIDGE_FALLBACK_ARGS="+string(b))
			} else {
				fallback = "0"
			}
		}
		env := append(os.Environ(),
			"BRIDGE_AGENT=claude",
			"BRIDGE_REMOTE_BIN="+remoteBin,
			"BRIDGE_LOCAL_BIN="+real,
			"BRIDGE_FALLBACK="+fallback,
			"BRIDGE_FORCE_BACKEND="+dec.Backend,
		)
		env = append(env, extra...)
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
		// dec.Reason 已经写明是哪一种"排不上"（名额 / 内存 / 执行端不可用），
		// 这里不要再自己加一句结论去覆盖它。
		//
		// 处理建议也要跟着原因走：本机 adapter 预算不够时，"拖到执行端"根本没用
		// ——远端会话同样要在本机占一个 adapter。只有"本地名额满"这类才适用。
		hint := "结束一个本地 claude 会话，或把会话拖到执行端后重试。"
		if strings.Contains(dec.Reason, "adapter") {
			hint = "先腾出本机内存（结束一个本地会话）后重试；远端会话同样需要本机的一个 adapter，换执行端解决不了。"
		}
		msg := fmt.Sprintf("这条会话暂时没地方跑：%s。%s", dec.Reason, hint)
		if strings.HasPrefix(dec.Reason, "affinity:") {
			msg = fmt.Sprintf("会话上次运行的执行端 %s 暂不可用（%s），等待超时。可用 bridge sched forget %s 放弃亲和后重试。", dec.Backend, dec.Reason, key)
		}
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
	// wrapper 被 adapter/codeg SIGKILL 时，真 claude 不能留下继续持有管道。
	// 但前台交互（用户在终端里跑 bridge claude）不能自成进程组：那样 claude
	// 第一次读终端就会吃 SIGTTIN 停住，整个会话看起来卡死。
	interactive := procutil.IsTerminal(os.Stdin)
	cmd.SysProcAttr = procutil.ChildSysProcAttrFor(interactive)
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
			if s, ok := sig.(syscall.Signal); ok {
				_ = procutil.SignalChild(cmd.Process.Pid, !interactive, s)
			}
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

// isResumeInvocation 判断这次 claude 启动是不是带明确会话 id 的恢复。
func isResumeInvocation(args []string) bool {
	for _, a := range args {
		if a == "--resume" || strings.HasPrefix(a, "--resume=") {
			return true
		}
	}
	return false
}

// isContinueInvocation 判断 --continue/-c。它没有稳定会话 id，不能用来
// 查持久 affinity，也不能在本地名额满时假装 resume 绕过 max_local_cli。
func isContinueInvocation(args []string) bool {
	for _, a := range args {
		if a == "--continue" || a == "-c" {
			return true
		}
	}
	return false
}

// claudeTranscriptReady 确保执行端能 --resume 到这条会话：把控制面的
// transcript 推到执行端（deploy/claude-transcript-sync.py 的 push-session）。
//
// 推不动就返回 false，调用方会留在本地恢复——本地有 codeg 读的那份 transcript，
// 至少不会把会话打断。脚本是 best-effort：没安装/执行端不可达/没有本地
// transcript 都算“未就绪”。
// cwdRuleKey 返回 cwd 级规则键（与 placement/shim 写入的键同源）。
// 用 placement.Lookup 而不是自己拼前缀：路径归一化（Abs/Clean）只应有一处实现。
func cwdRuleKey(pl *placement.Store, cwd string) string {
	if pl != nil {
		if k, _, ok := pl.Lookup("", cwd); ok && k != "" {
			return k
		}
	}
	abs, err := filepath.Abs(cwd)
	if err != nil {
		abs = cwd
	}
	return "cwd:" + filepath.Clean(abs)
}

// affLabel 让日志里的 affinity 后端永远可读：没有亲和时写 "-"，
// 而不是留一个空的 backend= 让人以为取值为空是 bug。
func affLabel(aff sched.Affinity, has bool) string {
	if !has || aff.Backend == "" {
		return "-"
	}
	return aff.Backend
}

// claudeTranscriptLocal 判断本地是否已经有这条会话的 transcript。
//
// 不猜 claude 的目录编码（cwd 里 / . _ 的转义规则随版本变，猜错就误判成
// "本地没有"），直接按文件名扫：每个会话一个 <sid>.jsonl。
func claudeTranscriptLocal(sid string) bool {
	if sid == "" {
		return false
	}
	root := os.Getenv("CLAUDE_CONFIG_DIR")
	if root == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return false
		}
		root = filepath.Join(home, ".claude")
	}
	hits, err := filepath.Glob(filepath.Join(root, "projects", "*", sid+".jsonl"))
	return err == nil && len(hits) > 0
}

func claudeTranscriptReady(sid, cwd string, logf *logger) bool {
	if sid == "" || cwd == "" {
		return false
	}
	bin := envOr("BRIDGE_CLAUDE_TRANSCRIPT_SYNC", "/home/collin/.local/bin/claude-transcript-sync")
	if st, err := os.Stat(bin); err != nil || st.IsDir() {
		logf.Printf("WRAP-TRANSCRIPT-SYNC-MISSING bin=%s err=%v", bin, err)
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "push-session", sid, cwd).CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if len(msg) > 240 {
			msg = msg[:240]
		}
		logf.Printf("WRAP-TRANSCRIPT-PUSH-ERR sid=%s err=%v out=%s", sid, err, msg)
		return false
	}
	logf.Printf("WRAP-TRANSCRIPT-PUSH-OK sid=%s", sid)
	return true
}
