package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/agentenv"
	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/pathmap"
	"github.com/stickland1101/bridge/internal/placement"
	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/procutil"
	"github.com/stickland1101/bridge/internal/router"
	"github.com/stickland1101/bridge/internal/sched"
	"github.com/stickland1101/bridge/internal/sessionclient"
	"github.com/stickland1101/bridge/internal/sessionfile"
	"github.com/stickland1101/bridge/internal/sessionlog"
)

// cmdShim 是 codeg 侧 PI_ACP_PI_COMMAND 的落点。
//
// 铁律：绝不向 stdout 写任何非协议内容。
// 任何日志错误都会污染 pi 的 RPC 流，导致 codeg 侧解析失败。
func cmdShim(args []string) {
	// 允许 `shim -- --mode rpc` 这种写法，去掉可选分隔符。
	if len(args) > 0 && args[0] == "--" {
		args = args[1:]
	}
	logf := newLogger()
	defer logf.Close()
	// 让路由层复用同一份日志，避免写 stderr 污染 RPC 流。
	router.Logf = logf.Printf

	// 会话生命周期事件：默认写到 ~/.local/state/bridge/sessions.jsonl，
	// 供 dash 的"失败事件"与"会话可视化"两个视图消费。BRIDGE_SESSIONS_FILE=0
	// 可显式关闭。cwd 只记 basename 之外的完整路径不含命令正文，避免泄密。
	sessPath := sessionlog.DefaultPath()
	if os.Getenv("BRIDGE_SESSIONS_FILE") == "0" {
		sessPath = ""
	} else if p := os.Getenv("BRIDGE_SESSIONS_FILE"); p != "" && p != "1" {
		sessPath = p
	}
	logf.sess = sessionlog.NewWriter(sessPath, sessionlog.NewSessionID(), "")
	// trace 优先用上游注入的（wrapper 可以把同一条任务 id 传下来）；没有就生成。
	// 它只进日志/事件，不参与协议或鉴权。
	traceID := strings.TrimSpace(os.Getenv("BRIDGE_TRACE_ID"))
	if traceID == "" {
		traceID = preflight.NewTraceID()
	}
	logf.sess.SetTrace(traceID)
	logf.event(sessionlog.KindStart, "", "", 0, false)

	// stdin 必须从第一毫秒就开始读：codeg 拉起进程后立刻就会写第一条 prompt，
	// 而这里还要探测/推目录、同步会话文件（可能几十秒）。没人读 stdin 时
	// 内核管道只有 64KB，写满后对端 write 阻塞 —— 用户看到的就是"消息发不出去"。
	// 读进来的输入按偏移保留：断线后能重发，回落本地时能从头重放。
	stdinBuf := sessionclient.NewInput(8 << 20)
	go stdinBuf.Feed(os.Stdin)

	// 被上游终止（codeg 结束会话时发 SIGTERM）要体面收场：通知执行端立刻回收
	// 远端进程，而不是让它空等一个 detach 宽限期、白占一个会话槽。
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)

	cwd, err := os.Getwd()
	if err != nil {
		cwd = "/"
	}
	if logf.sess != nil {
		logf.sess.SetCwd(cwd)
	}
	remoteBin := envOr("BRIDGE_REMOTE_BIN", "pi")
	localBin := envOr("BRIDGE_LOCAL_BIN", "/usr/local/bin/pi")
	cfgPath := envOr("BRIDGE_CONFIG", defaultConfigPath())
	fallback := envOr("BRIDGE_FALLBACK", "1") == "1"
	// 远端 argv 可能被改写过（例如透明模式把 MCP 换成执行端 relay）。
	// 远端“起进程”阶段就失败时用这份原始 argv 本地重跑，才能真正 fail-open。
	localArgs := args
	if raw := strings.TrimSpace(os.Getenv("BRIDGE_FALLBACK_ARGS")); raw != "" {
		if orig := parseArgvJSON(raw); len(orig) > 0 {
			localArgs = orig
			logf.Printf("FALLBACK-ARGS 使用原始 argv（%d 项）", len(orig))
		} else {
			logf.Printf("FALLBACK-ARGS 解析失败，改用当前 argv")
		}
	}

	logf.Printf("SHIM-IN cwd=%s argv=%v cfg=%s", cwd, sanitizeArgsForLog(args), cfgPath)

	rt, err := router.Load(cfgPath)
	if err != nil {
		logf.Printf("CONFIG-ERR %v", err)
		// 已经发过 START，必须补 FALLBACK/END，否则面板会一直以为是运行中。
		logf.event(sessionlog.KindFallback, "", "config load error", 0, true)
		logf.event(sessionlog.KindEnd, "", "config load error", 127, true)
		if fallback {
			execLocal(logf, localBin, localArgs, stdinBuf, sigCh)
		}
		os.Exit(127)
	}

	// 放置规则：面板拖拽写、shim 读。读不到就按默认选路，绝不因为它挂掉会话。
	pl, perr := placement.Load(placement.DefaultPath())
	if perr != nil {
		logf.Printf("PLACEMENT-LOAD-ERR %v", perr)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var gotSignal os.Signal
	sigDone := make(chan struct{})
	go func() {
		select {
		case gotSignal = <-sigCh:
			logf.Printf("SIGNAL %v", gotSignal)
			cancel()
		case <-ctx.Done():
		}
		close(sigDone)
	}()

	// 本地兜底也要有标记，否则 guard 会误判无活跃会话。
	markRelease := markActive(logf)
	defer markRelease()

	baseArgv := append([]string{remoteBin}, args...)
	cfg := rt.Config()
	remoteCwd := pathmap.Map(cwd, cfg.PathMap)
	if remoteCwd != cwd {
		logf.Printf("PATH-MAP %s -> %s", cwd, remoteCwd)
	}

	// agent 类型决定后面是否做 pi 专属的会话文件同步、认证同步。
	agent := detectAgent(remoteBin)

	// 会话文件同步计划。pi-acp 恢复会话时传的 --session 可能是执行端路径
	// （/tmp/.pi/...），直接透传会让执行端找不到文件、新建只有 header 的空会话，
	// 前端表现就是「当前会话暂无消息」。这里解析出本地文件与远端路径，
	// 转发前推送、结束后拉回。
	// claude 的 argv 里也有 --session-id/--resume，必须隔离，不能让 pi 的
	// 解析器改写/注入 --session。
	sessPlan, sessOK := sessionfile.Resolve(args, cwd)
	if sched.Class(agent) != "pi" {
		sessPlan, sessOK = sessionfile.Plan{}, false
	}
	if sessOK && sessPlan.Active() {
		logf.Printf("SESSION-PLAN kind=%d local=%q has_local=%v expected_id=%s",
			sessPlan.Kind, sessPlan.LocalPath, sessPlan.HasLocal, sessPlan.ExpectedID)
	}
	if sessPlan.ExpectedID != "" {
		logf.sess.SetSID(sessPlan.ExpectedID) // 面板据此把放置规则精确绑到这条会话
	}

	policy, schedMgr := loadSchedPolicy(logf)
	// --fork 的 ExpectedID 是**源会话**的 id；用它做 affinity 键会读写父会话的
	// 落点。分叉在拿到自己的新 id 之前退化为 cwd 键（cwd 不参与 affinity）。
	keyID := sessPlan.ExpectedID
	if sessOK && sessPlan.Kind == sessionfile.KindFork {
		keyID = ""
	}
	schedKey := schedSessionKey(keyID, args, cwd)
	_, pinRule, pinned := pl.Lookup(keyID, cwd)
	pinBackend := ""
	if pinned {
		pinBackend = pinRule.Backend
	}
	// wrapper 已经决策过远端；把目标钉住，避免 shim 二次决策漂移。
	if forced := envOr("BRIDGE_FORCE_BACKEND", ""); forced != "" {
		pinBackend = forced
	}
	remoteOK := remoteCapable(ctx, rt, agent)
	// 直接调用 shim（deploy/claude-bridge）不会经过 wrapper 的 transcript 检查。
	// claude resume/continue 只有 wrapper 明确放行（BRIDGE_FORCE_BACKEND）或
	// 运维显式打开开关时才允许远端，否则一律本地。
	if sched.Class(agent) == "claude" && (isResumeInvocation(args) || isContinueInvocation(args)) &&
		envOr("BRIDGE_FORCE_BACKEND", "") == "" &&
		envOr("BRIDGE_CLAUDE_ALLOW_RESUME_REMOTE", "") != "1" {
		logf.Printf("CLAUDE-RESUME-DIRECT 未经 wrapper transcript 检查，保持本地")
		remoteOK = false
		if pinBackend != "" && pinBackend != placement.BackendLocal {
			logf.Printf("CLAUDE-RESUME-DIRECT pin=%s -> local（transcript 未确认）", pinBackend)
			pinBackend = placement.BackendLocal
		}
	}
	estRemote := policy.RemoteCost(agent)
	// 恢复会话（不是新建）时，持久 affinity 的“等后端、别拉回本地”语义才生效。
	// pi 的会话文件解析能区分 --session/--resume 与新建；fork 是新建会话。
	resumed := sessOK && sessPlan.Kind != sessionfile.KindNew &&
		sessPlan.Kind != sessionfile.KindNone && sessPlan.Kind != sessionfile.KindFork
	if sched.Class(agent) == "claude" && (isResumeInvocation(args) || isContinueInvocation(args)) {
		// claude 的 sessPlan 被刻意禁用；恢复会话要用内存而不是 CLI 名额准入，
		// 否则本地已有一个 claude 时会被 max_local_cli 挡成 queue。
		resumed = true
	}
	if a, ok := schedMgr.AffinityFor(schedKey); ok {
		logf.Printf("AFFINITY backend=%s agent=%s updated=%d", a.Backend, a.Agent, a.UpdatedAt)
	}

	req := router.Request{NeedSession: true, Agent: agent, EstMB: estRemote, NeedRemote: remoteOK}
	var cands []client.Backend
	if policy.Mode == sched.ModeEnforce {
		cands = rt.CandidatesFor(ctx, req)
		if extra := rt.QueuedCandidatesFor(ctx, req); len(extra) > 0 {
			cands = append(cands, extra...)
			logf.Printf("SATURATED-QUEUE %d backend(s): %v", len(extra), namesOf(extra))
		}
	} else {
		// observe/off：完全沿用旧选路，保证“只观察不改行为”。
		cands = rt.Candidates(ctx, true)
		if extra := rt.QueuedCandidates(ctx, true); len(extra) > 0 {
			cands = append(cands, extra...)
			logf.Printf("SATURATED-QUEUE %d backend(s): %v", len(extra), namesOf(extra))
		}
	}
	// 空载语义：没有任何远端（执行端挂载）候选时，分流整体不生效，
	// 会话直接回落本地 agent——不做任何唤醒/启停，也不等待。
	logf.Printf("CANDIDATES %d remote=%v", len(cands), hasRemote(cands))
	logf.Printf("SCHED-CONFIG mode=%s key=%s agent=%s pin=%q remote_capable=%v est_remote_mb=%d",
		policy.Mode, schedKey, agent, pinBackend, remoteOK, estRemote)

	decided := false
	if policy.Mode != sched.ModeOff {
		decide := func(ignoreAffinity bool) (sched.Decision, error) {
			return schedMgr.Decide(sched.Request{
				Key:                schedKey,
				Agent:              agent,
				Cwd:                cwd,
				Pin:                pinBackend,
				RemoteCapable:      remoteOK,
				Candidates:         buildSchedCandidates(ctx, rt, agent),
				ConfiguredBackends: configuredBackends(rt),
				Resume:             resumed,
				IgnoreAffinity:     ignoreAffinity,
				EstRemoteMB:        estRemote,
			})
		}
		dec, derr := decide(false)
		if derr != nil {
			logf.Printf("SCHED-ERR %v（fail-open，沿用旧选路）", derr)
		} else {
			logf.Printf("SCHED-DECISION mode=%s backend=%s reason=%q predicted=%s/%s headroom=%dMB local_cli=%d adapters=%d working=%dMB",
				dec.Mode, dec.Backend, dec.Reason, dec.PredictedMode, dec.PredictedBackend,
				dec.LocalHeadroomMB, dec.LocalCLICount, dec.LocalAdapters, dec.LocalWorkingMB)
			// observe 只写 shim 日志，不往 sessionlog 里塞 PLACE 事件：
			// 否则面板的放置事件计数会变，回归/运维都以为真的改了选路。
			if policy.Mode == sched.ModeEnforce {
				logf.event(sessionlog.KindPlace, dec.Backend, "sched:"+dec.Reason, 0, false)
			}
			if policy.Mode == sched.ModeEnforce {
				deadline := time.Now().Add(schedMgr.WaitFor(dec))
				for dec.Mode == sched.DecisionQueue && time.Now().Before(deadline) {
					time.Sleep(time.Second)
					dec, derr = decide(false)
					if derr != nil {
						break
					}
				}
				// 软 affinity：等不到执行端就回默认选路（通常是本地），但把原因
				// 写进事件；strict=true 时保持旧语义，明确失败。
				if derr == nil && dec.Mode == sched.DecisionQueue && !policy.Affinity.IsStrict() {
					if alt, aerr := decide(true); aerr == nil && alt.Mode != sched.DecisionQueue {
						logf.Printf("SCHED-AFFINITY-FALLBACK reason=%q -> %s/%s", dec.Reason, alt.Mode, alt.Backend)
						logf.event(sessionlog.KindFallback, alt.Backend, "affinity fallback: "+dec.Reason, 0, true)
						if alt.Mode == sched.DecisionLocal {
							// 回落本地后 execLocal 会接管进程并 os.Exit；先给这条
							// shim 会话一个 END，面板才不会永远停在 fallback。
							logf.event(sessionlog.KindEnd, "local", "affinity fallback", 0, false)
						}
						dec = alt
					}
				}
				if derr != nil {
					logf.Printf("SCHED-ERR %v（fail-open，沿用旧选路）", derr)
				} else {
					switch dec.Mode {
					case sched.DecisionLocal:
						logf.Printf("SCHED-LOCAL reason=%q", dec.Reason)
						execLocal(logf, localBin, localArgs, stdinBuf, sigCh)
					case sched.DecisionFail:
						logf.Printf("SCHED-FAIL backend=%s reason=%q", dec.Backend, dec.Reason)
						logf.event(sessionlog.KindEnd, dec.Backend, "sched: "+dec.Reason, 1, true)
						os.Exit(1)
					case sched.DecisionQueue:
						logf.Printf("SCHED-QUEUE-TIMEOUT backend=%s reason=%q", dec.Backend, dec.Reason)
						logf.event(sessionlog.KindEnd, dec.Backend, "sched queue timeout: "+dec.Reason, 1, true)
						os.Exit(1)
					case sched.DecisionRemote:
						if pinBackend != "" {
							cands = onlyBackend(cands, dec.Backend)
							if len(cands) == 0 {
								cands = pinCandidates(rt, ctx, dec.Backend, logf)
							}
						} else {
							cands = reorderBackend(cands, dec.Backend)
						}
						decided = true
					}
				}
			}
		}
	}

	// 放置规则：决定这条会话"应该在哪跑"。它不会迁移正在运行的进程，
	// 只影响本次（下一次接续/新建）选路。
	// enforce 模式下调度器已经吸收了 pin（包括 local），这里不再重复。
	if !decided && pinned {
		pin := pinRule
		logf.Printf("PLACEMENT backend=%s key_sid=%q cwd=%s", pin.Backend, sessPlan.ExpectedID, cwd)
		logf.event(sessionlog.KindPlace, pin.Backend, "placement="+pin.Backend, 0, false)
		if pin.Backend == placement.BackendLocal {
			// 明确要求不分流：即使远端在线也不去。这是"本会话不能离开本机"的保证。
			logf.Printf("PLACEMENT-LOCAL 按放置规则在本地运行")
			execLocal(logf, localBin, localArgs, stdinBuf, sigCh)
		}
		if !backendConfigured(rt, pin.Backend) {
			logf.Printf("PLACEMENT-UNKNOWN backend=%s 不在 backends.json 里", pin.Backend)
			logf.event(sessionlog.KindEnd, pin.Backend, "placement backend not configured", 1, true)
			os.Exit(1)
		}
		cands = pinCandidates(rt, ctx, pin.Backend, logf)
		if len(cands) == 0 {
			logf.Printf("PLACEMENT-UNAVAILABLE backend=%s 在等待时限内不可用；不回落本地（放置规则是硬约束）", pin.Backend)
			logf.event(sessionlog.KindEnd, pin.Backend, "placement backend unavailable", 1, true)
			os.Exit(1)
		}
	}

	for _, b := range cands {
		if b.Local {
			continue
		}
		c := client.New(b)
		// 这个后端的 pi 配置/会话目录以它自报的 health 为准；缓存没有就现探一次。
		h, ok := rt.Cached(b.Name)
		if !ok {
			h = c.Health(ctx)
		}
		agentDir := remoteAgentDir(h)
		sessionsDir := remoteSessionsDir(h)
		// 远端（沙箱/临时磁盘）工作目录可能为空，先探测再按需推送，
		// 避免每次都白传几十 MB。
		if cfg.AutoPush {
			pushStart := time.Now()
			if st, serr := c.Stat(ctx, remoteCwd); serr != nil {
				logf.Printf("AUTOPUSH-SKIP backend=%s stat_err=%v", b.Name, serr)
			} else if !st.Exists || st.Entries == 0 {
				limitMB := atoiOr(envOr("BRIDGE_AUTOPUSH_MAX_MB", "200"), 200)
				if size, tooBig := dirSizeExceeds(cwd, int64(limitMB)<<20); tooBig {
					logf.Printf("AUTOPUSH-SKIP too_large size>%dMB cwd=%s", limitMB, cwd)
					continue
				} else {
					logf.Printf("AUTOPUSH backend=%s %s -> %s size=%.1fMB", b.Name, cwd, remoteCwd, float64(size)/(1<<20))
				}
				if n, perr := c.PushDir(ctx, cwd, remoteCwd); perr != nil {
					logf.Printf("AUTOPUSH-ERR %v%s", perr, remoteOwnershipHint(perr))
					// 解包失败会留下"部分写入"的远端目录：绝不能拿它当工作区起会话，
					// 否则 agent 跑在缺文件的树上，而且非空目录会让后续 autopush 永远跳过。
					// 换下一个后端（或回落到本地），把这次失败当作该后端不可用。
					rt.Invalidate(b.Name)
					continue
				} else {
					logf.Printf("AUTOPUSH-OK bytes=%d ms=%d", n, time.Since(pushStart).Milliseconds())
				}
			}
		}
		if cfg.SyncPiAuth && sched.Class(agent) == "pi" {
			logf.Printf("AUTH-DIR backend=%s child_home=%q agent_dir=%s sessions=%s", b.Name, h.ChildHome, agentDir, sessionsDir)
			ensurePiAuth(ctx, c, agentDir, logf)
		}
		if !ensureRemoteDisk(ctx, c, b.Name, remoteSessionHome(h), sessionsDir, logf) {
			rt.Invalidate(b.Name)
			continue
		}
		start := time.Now()
		argv := append([]string(nil), baseArgv...)
		sessionRemotePath := ""
		if sessOK && sessPlan.Active() {
			res := prepareSession(ctx, c, sessPlan, cwd, remoteCwd, sessionsDir, logf)
			switch {
			case res.abandon:
				// 会话文件已损坏且无法修复：丢掉恢复参数让 pi 新建会话。
				// 继续把坏文件传给 pi，它会直接 code=1 退出并打断 ACP 流。
				argv = append([]string{remoteBin}, sessionfile.StripSessionArgs(args)...)
			case res.remotePath != "":
				sessionRemotePath = res.remotePath
				argv = append([]string{remoteBin}, sessPlan.RemoteArgv(args, res.remotePath)...)
			}
		}
		// 是否走可恢复会话由执行端说了算（health.session_resume：它配置了 detach 宽限期）。
		// BRIDGE_SHIM_RESUME=0 可强制退回直通模式。
		resume := h.SessionResume && envOr("BRIDGE_SHIM_RESUME", "1") != "0"
		// Node 系 agent（pi 等）自带旧 CA bundle，可能不认执行端系统 CA 里的新根证书
		// （典型的 UNABLE_TO_GET_ISSUER_CERT_LOCALLY）。执行端的 fs API 只能看
		// workspace，不能 stat /etc/ssl，因此改用远端 /bin/sh 自选系统 CA；同时把
		// 控制面 shim 已有的 Node 资源参数带过去，避免远端默认值把内存调优吃掉。
		dialArgv := remoteEnvArgv(argv)
		logf.Printf("REMOTE-CA discovery=shell")
		backendName := b.Name
		pc := sessionclient.Config{
			Dial: func(ctx context.Context) (*websocket.Conn, error) {
				if resume {
					return c.SessionResumableTraced(ctx, remoteCwd, dialArgv, traceID)
				}
				return c.SessionTraced(ctx, remoteCwd, dialArgv, traceID)
			},
			Resume: resume,
			Input:  stdinBuf,
			Stdout: os.Stdout,
			Stderr: os.Stderr,
			Logf:   logf.Printf,
			Event: func(kind, reason string, fail bool) {
				logf.event(kind, backendName, reason, 0, fail)
			},
			MaxAttempts:  atoiOr(envOr("BRIDGE_RESUME_MAX_ATTEMPTS", "240"), 240),
			MaxTotalWait: resumeWaitBudget(&h),
			// 执行端"暂时起不来"（workspace 属主抖动 → chdir EACCES、fd 用光等）
			// 不该一次就把会话打到本地：本地内存一满，整条调度链都会被拖住。
			// 默认最多等 10 次（0.5s 起翻倍，封顶 15s，合计约 90s），要覆盖执行端
			// 属主自愈 cron 的一分钟周期 → /etc/cron.d/bridge-work-ownership。
			StartRetryAttempts: atoiOr(envOr("BRIDGE_START_RETRY_ATTEMPTS", "10"), 10),
			// 边缘代理 / LB 常会掐掉长时间静默的 WS；pi 思考阶段可能几十秒没有帧。
			PingEvery: time.Duration(atoiOr(envOr("BRIDGE_WS_PING", "25"), 25)) * time.Second,
		}
		// 重连成功后做一次会话文件增量对齐（可选，默认关闭）。
		if resume && envOr("BRIDGE_SESSION_INCREMENTAL", "0") == "1" && sessionRemotePath != "" {
			pc.OnResume = func() {
				rc, rcancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer rcancel()
				reconcileSessionIncremental(rc, c, sessPlan, cwd, remoteCwd, sessionRemotePath, logf)
			}
		}
		// 故障转移后更新租约，下一次接续不要回到已经失败的后端。
		_ = schedMgr.SetBackend(schedKey, b.Name, "remote")
		logf.Printf("FORWARD backend=%s url=%s resume=%v prep_ms=%d", b.Name, b.URL, resume, time.Since(start).Milliseconds())
		logf.event(sessionlog.KindRoute, b.Name, "", 0, false)
		stopHeartbeat := startHeartbeat(logf)
		res := sessionclient.Run(ctx, pc)
		stopHeartbeat()

		if res.NeverConnected && gotSignalOrNil(sigDone, &gotSignal) == nil {
			// 这个后端压根没接上：换下一个。输入一个字节都没丢（仍从 0 保留）。
			logf.Printf("DIAL-FAIL backend=%s err=%s%s", b.Name, res.Reason, remoteOwnershipHintText(res.Reason))
			if isColabBackend(rt, b) {
				// 临时执行端连不上往往不是"这一条会话的问题"：记录连续失败，
				// 冷却期内不再把新会话送给它，避免每次重试都白等一轮。
				schedMgr.NoteRemoteFailure(b.Name, res.Reason)
				logf.Printf("COLAB-FAIL backend=%s reason=%s", b.Name, res.Reason)
			}
			rt.Invalidate(b.Name)
			continue
		}
		if !res.NeverConnected {
			// 至少成功建立过会话：清掉该后端的连续失败冷却。
			schedMgr.NoteRemoteSuccess(b.Name)
		}
		if sessionRemotePath != "" {
			// 被信号终止时上游很快会补一刀 SIGKILL，拉回会话文件只给很短的时间。
			pullWait := 60 * time.Second
			if gotSignalOrNil(sigDone, &gotSignal) != nil {
				pullWait = 8 * time.Second
			}
			pullCtx, pullCancel := context.WithTimeout(context.Background(), pullWait)
			finishSession(pullCtx, c, sessPlan, cwd, remoteCwd, sessionRemotePath, logf)
			pullCancel()
		}
		logf.Printf("SHIM-OUT backend=%s code=%d exited=%v fallback=%v reason=%q total_ms=%d",
			b.Name, res.Code, res.Exited, res.Fallback, res.Reason, time.Since(start).Milliseconds())
		if sig := gotSignalOrNil(sigDone, &gotSignal); sig != nil {
			logf.event(sessionlog.KindEnd, b.Name, "signal "+sig.String(), 128+int(sig.(syscall.Signal)), false)
			os.Exit(128 + int(sig.(syscall.Signal)))
		}
		if !res.Exited && res.Fallback && fallback {
			// 远端不可恢复且从未输出：本地从头执行是安全的，不会重复输出。
			logf.event(sessionlog.KindFallback, b.Name, res.Reason, 0, true)
			_ = schedMgr.SetLocal(schedKey)
			// execLocal 接管进程后不会回来；先闭环这条 shim 会话。
			logf.event(sessionlog.KindEnd, "local", "remote fallback: "+res.Reason, 0, false)
			execLocal(logf, localBin, localArgs, stdinBuf, sigCh)
		}
		logf.event(sessionlog.KindEnd, b.Name, res.Reason, res.Code, res.Code != 0)
		os.Exit(res.Code)
	}

	// 零执行器（no-executor）：没有任何远端候选时，分流整体不生效，
	// 会话直接回落本地 agent——这是「未分流」的正常语义，不是故障。
	// 不唤醒、不启停、不等待（与 design §7.1 一致）。
	logf.Printf("NO-BACKEND no_executor=true not_offloaded=true fallback=%v", fallback)
	logf.event(sessionlog.KindFallback, "", "no executor", 0, false)
	if fallback {
		_ = schedMgr.SetLocal(schedKey)
		logf.event(sessionlog.KindEnd, "local", "no executor -> local", 0, false)
		execLocal(logf, localBin, localArgs, stdinBuf, sigCh)
	}
	logf.event(sessionlog.KindEnd, "", "no executor, no fallback", 1, true)
	os.Exit(1)
}

// sessionSync 是 prepareSession 的结论。
type sessionSync struct {
	remotePath string // 可用的执行端会话路径；空表示沿用原始参数
	abandon    bool   // 会话文件已损坏且无法修复，必须丢弃恢复参数
}

// prepareSession 在转发前对齐本地与执行端的会话文件。
//
// 顺序：先看执行端是否已有更完整的版本（有则拉回本地），再把本地版本推上去。
// 两侧内容都要先过 sessionfile.Sanitize：pi 遇到非法会话文件会直接 code=1
// 退出（不是返回 RPC 错误），把坏文件递给它等于把会话打死。
func prepareSession(ctx context.Context, c *client.Client, plan sessionfile.Plan, cwd, remoteCwd, sessionsRoot string, logf *logger) sessionSync {
	remotePath := plan.RemotePathFrom(sessionsRoot, remoteCwd)
	if remotePath == "" {
		return sessionSync{}
	}

	// JSONL 是追加写，行数比字节数更能反映"谁更新"（本地 cwd 路径通常更长）。
	// 只统计「合法行」，否则执行端的半截尾行会让它显得更完整。
	var localData []byte
	localOK := false
	localHadBytes := false
	localLines := 0
	if plan.HasLocal && plan.LocalPath != "" {
		if raw, err := os.ReadFile(plan.LocalPath); err == nil && len(raw) > 0 {
			localHadBytes = true
			if fixed, repaired, ok := sessionfile.Sanitize(raw); ok {
				localData, localOK = fixed, true
				if repaired {
					logf.Printf("SESSION-REPAIR-LOCAL bytes=%d->%d path=%s", len(raw), len(fixed), plan.LocalPath)
					if werr := sessionfile.WriteLocal(plan.LocalPath, fixed); werr != nil {
						logf.Printf("SESSION-REPAIR-LOCAL-ERR %v", werr)
					}
				}
			} else {
				logf.Printf("SESSION-LOCAL-INVALID bytes=%d path=%s", len(raw), plan.LocalPath)
			}
		}
	}
	if localOK {
		localLines = sessionfile.LineCount(localData)
	}

	// 执行端：只有 header 匹配预期 id 的内容才认。
	var remoteData []byte
	remoteOK := false
	remoteLines := 0
	remote, rerr := c.GetFile(ctx, remotePath)
	remoteHadBytes := rerr == nil && len(remote) > 0
	if remoteHadBytes {
		if h, ok := sessionfile.ReadHeader(remote); !ok {
			logf.Printf("SESSION-REMOTE-INVALID bytes=%d no_header path=%s", len(remote), remotePath)
		} else if plan.ExpectedID != "" && h.ID != plan.ExpectedID {
			logf.Printf("SESSION-REMOTE-ID-MISMATCH got=%s want=%s", h.ID, plan.ExpectedID)
		} else if fixed, repaired, ok := sessionfile.Sanitize(remote); ok {
			remoteData, remoteOK = fixed, true
			remoteLines = sessionfile.LineCount(fixed)
			if repaired {
				logf.Printf("SESSION-REMOTE-REPAIR bytes=%d->%d path=%s", len(remote), len(fixed), remotePath)
			}
		}
	}

	// 1) 执行端更完整：先拉回本地，避免用旧副本覆盖。
	if remoteOK && remoteLines > localLines {
		target := plan.LocalTarget(cwd, remotePath)
		data := remoteData
		if rewritten, ok := sessionfile.RewriteHeaderCwd(remoteData, cwd); ok {
			data = rewritten
		}
		if werr := sessionfile.WriteLocal(target, data); werr != nil {
			logf.Printf("SESSION-PULL-PRE-ERR %v", werr)
		} else {
			logf.Printf("SESSION-PULL-PRE ok lines=%d -> %s", remoteLines, target)
			localData, localOK, localLines = data, true, remoteLines
		}
	}

	// 2) 本地可用且不落后（或执行端根本没有/不可用）：推上去。
	if localOK && (!remoteOK || localLines > remoteLines) {
		payload := localData
		if rewritten, ok := sessionfile.RewriteHeaderCwd(localData, remoteCwd); ok {
			payload = rewritten
		}
		dir := filepath.Dir(remotePath)
		if perr := c.PutFile(ctx, dir, filepath.Base(remotePath), payload, 0o644); perr != nil {
			logf.Printf("SESSION-PUSH-ERR %v", perr)
		} else {
			logf.Printf("SESSION-PUSH ok bytes=%d lines=%d -> %s", len(payload), localLines, remotePath)
		}
		return sessionSync{remotePath: remotePath}
	}
	if localOK && remoteOK {
		logf.Printf("SESSION-PUSH-SKIP in_sync lines=%d", localLines)
		return sessionSync{remotePath: remotePath}
	}
	if remoteOK {
		// 本地没有内容但执行端有：直接用执行端的，结束时会拉回。
		return sessionSync{remotePath: remotePath}
	}

	// 3) 两侧都没有内容：把路径交给 pi，它会就地新建（保持原行为）。
	if !localHadBytes && !remoteHadBytes {
		return sessionSync{remotePath: remotePath}
	}

	// 4) 有内容但都不可用：交给 pi 只会 code=1 退出，改为新建会话并隔离残骸。
	logf.Printf("SESSION-ABANDON no_usable_file remote=%s local=%q", remotePath, plan.LocalPath)
	quarantineSessionFile(plan.LocalPath, logf)
	return sessionSync{abandon: true}
}

// 磁盘阈值：低于 warn 先尝试回收，低于 hard 直接拒绝在该后端开会话。
const (
	diskWarnMB = 128
	diskHardMB = 32
)

// ensureRemoteDisk 在开会话前确认执行端「会话 HOME 分区」还有空间。
//
// 执行端的 child-home 可能是 /tmp 这个 tmpfs，也可能是 -child-home 指定的
// 持久盘；pi 的会话文件/缓存就写在那里。写满时 pi 会以 ENOSPC 退出
// （code=1），codeg 侧只表现为「空回复」——2026-11-19 那次连点 8 次合并
// 全部失败就是这个原因。这里先回收可再生内容，仍然不足就跳过该后端：
// 宁可降级到本地/下一个后端，也不要产出空回复。
func ensureRemoteDisk(ctx context.Context, c *client.Client, backend, remoteHome, sessionsRoot string, logf *logger) bool {
	si := c.SysInfo(ctx)
	if !si.OK || si.HomeTotal == 0 {
		return true // 拿不到画像就不拦，保持原行为
	}
	if si.HomeFree >= diskWarnMB {
		return true
	}
	logf.Printf("DISK-LOW backend=%s path=%s free=%dMB used=%.1f%%", backend, si.HomePath, si.HomeFree, si.HomeUsedP)
	cleanupRemoteDisk(ctx, c, remoteHome, sessionsRoot, logf)
	si = c.SysInfo(ctx)
	if !si.OK || si.HomeTotal == 0 {
		return true
	}
	if si.HomeFree < diskHardMB {
		logf.Printf("SESSION-REFUSE-DISK backend=%s path=%s free=%dMB (<%dMB)", backend, si.HomePath, si.HomeFree, diskHardMB)
		return false
	}
	logf.Printf("DISK-RECLAIMED backend=%s free=%dMB", backend, si.HomeFree)
	return true
}

// cleanupRemoteDisk 回收执行端 HOME 里可再生的内容（缓存/旧日志/0 字节会话残骸）。
// 路径通过 argv 传入，不拼进 shell 字符串；非法/可疑根（非绝对路径、/）直接跳过。
func cleanupRemoteDisk(ctx context.Context, c *client.Client, remoteHome, sessionsRoot string, logf *logger) {
	if !filepath.IsAbs(remoteHome) || filepath.Clean(remoteHome) == "/" {
		remoteHome = ""
	}
	if !filepath.IsAbs(sessionsRoot) || filepath.Clean(sessionsRoot) == "/" {
		sessionsRoot = ""
	}
	const script = `home=$1; sessions=$2
rm -rf /tmp/.cache/pip /tmp/.cache/node-gyp /tmp/.npm/_cacache 2>/dev/null
if [ -n "$home" ] && [ "$home" != "/tmp" ]; then
  rm -rf "$home/.cache/pip" "$home/.cache/node-gyp" "$home/.npm/_cacache" 2>/dev/null
fi
find /tmp -maxdepth 1 -name 'pi-bash-*.log' -mmin +30 -delete 2>/dev/null
find /tmp/.pi/agent/sessions -name '*.jsonl' -size 0 -delete 2>/dev/null
if [ -n "$sessions" ]; then
  find "$sessions" -name '*.jsonl' -size 0 -delete 2>/dev/null
fi
true`
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	// Cwd 必须落在后端允许的根目录内，否则服务端直接 403。
	code, err := c.Exec(cctx, client.ExecReq{
		Argv:     []string{"sh", "-c", script, "sh", remoteHome, sessionsRoot},
		Cwd:      "/tmp",
		TimeoutS: 25,
	}, nil)
	if err != nil {
		logf.Printf("DISK-CLEANUP-FAIL err=%v", err)
		return
	}
	logf.Printf("DISK-CLEANUP ok code=%d", code)
}

// quarantineSessionFile 把不可用的本地会话文件挪出 sessions 目录。
//
// 留在原地会被 --continue / 按 id 查找再次选中，形成「坏文件 → 崩溃 →
// 又生成坏文件」的循环，所以必须移走，而不是只记日志。
func quarantineSessionFile(path string, logf *logger) {
	if path == "" {
		return
	}
	if st, err := os.Stat(path); err != nil || st.IsDir() {
		return
	}
	home := os.Getenv("HOME")
	if home == "" {
		if u, err := user.Current(); err == nil {
			home = u.HomeDir
		}
	}
	if home == "" {
		return
	}
	dir := filepath.Join(home, ".local", "state", "bridge", "quarantine")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		logf.Printf("SESSION-QUARANTINE-ERR %v", err)
		return
	}
	dst := filepath.Join(dir, fmt.Sprintf("%s.%d", filepath.Base(path), time.Now().Unix()))
	if err := os.Rename(path, dst); err != nil {
		logf.Printf("SESSION-QUARANTINE-ERR %v", err)
		return
	}
	logf.Printf("SESSION-QUARANTINE -> %s", dst)
}

// finishSession 在会话结束后把执行端的最新文件拉回本地。
//
// header 里的 session id 与预期不符时放弃，防止把别的会话内容覆盖到已有历史上；
// 内容非法时同样放弃，避免把坏文件带回控制面。
func finishSession(ctx context.Context, c *client.Client, plan sessionfile.Plan, cwd, remoteCwd, remotePath string, logf *logger) {
	if remotePath == "" {
		return
	}
	data, err := c.GetFile(ctx, remotePath)
	if err != nil {
		logf.Printf("SESSION-PULL-SKIP %v", err)
		return
	}
	if len(data) == 0 {
		return
	}
	if h, ok := sessionfile.ReadHeader(data); ok && plan.ExpectedID != "" && h.ID != plan.ExpectedID {
		logf.Printf("SESSION-PULL-SKIP id_mismatch got=%s want=%s", h.ID, plan.ExpectedID)
		return
	}
	fixed, repaired, ok := sessionfile.Sanitize(data)
	if !ok {
		logf.Printf("SESSION-PULL-SKIP invalid bytes=%d", len(data))
		return
	}
	if repaired {
		logf.Printf("SESSION-PULL-REPAIR bytes=%d->%d", len(data), len(fixed))
	}
	target := plan.LocalTarget(cwd, remotePath)
	payload := fixed
	if rewritten, ok := sessionfile.RewriteHeaderCwd(fixed, cwd); ok {
		payload = rewritten
	}
	if werr := sessionfile.WriteLocal(target, payload); werr != nil {
		logf.Printf("SESSION-PULL-ERR %v", werr)
	} else {
		logf.Printf("SESSION-PULL ok bytes=%d -> %s", len(payload), target)
	}

}

// reconcileSessionIncremental 在断线重连成功后做一次「基于 cursor 的增量对齐」。
//
// 与 prepareSession（会话开始前）/finishSession（结束后）不同，它在会话进行中、
// 每次成功 attach 后调用，让断开期间执行端追加的内容被合并回本地，
// 实现「连通后同步、文件与连接解耦」（设计文档 §5）。
// 真分叉时把两侧追加写到 .conflict 文件告警，绝不静默丢数据。
func reconcileSessionIncremental(ctx context.Context, c *client.Client, plan sessionfile.Plan, cwd, remoteCwd, remotePath string, logf *logger) {
	if remotePath == "" || !plan.Active() || plan.LocalPath == "" {
		return
	}
	remote, err := c.GetFile(ctx, remotePath)
	if err != nil || len(remote) == 0 {
		logf.Printf("SESSION-RECONCILE-SKIP %v", err)
		return
	}
	if h, ok := sessionfile.ReadHeader(remote); ok && plan.ExpectedID != "" && h.ID != plan.ExpectedID {
		logf.Printf("SESSION-RECONCILE-SKIP id_mismatch got=%s want=%s", h.ID, plan.ExpectedID)
		return
	}
	local, lerr := os.ReadFile(plan.LocalPath)
	if lerr != nil {
		local = nil
	}
	curLocal, curRemote := sessionfile.ComputeCursor(local), sessionfile.ComputeCursor(remote)
	m := sessionfile.MergeJSONL(local, remote)
	logf.Printf("SESSION-RECONCILE action=%s local_lines=%d/%s remote_lines=%d/%s",
		m.Action, curLocal.Lines, curLocal.Hash[:8], curRemote.Lines, curRemote.Hash[:8])

	switch m.Action {
	case sessionfile.MergeEqual, sessionfile.MergeRemoteNewer:
		// 远端更完整：拉回本地（header cwd 改回本地）。
		payload := remote
		if rewritten, ok := sessionfile.RewriteHeaderCwd(remote, cwd); ok {
			payload = rewritten
		}
		if werr := sessionfile.WriteLocal(plan.LocalPath, payload); werr != nil {
			logf.Printf("SESSION-RECONCILE-WRITE-ERR %v", werr)
		}
	case sessionfile.MergeLocalNewer:
		// 本地更完整：推到远端（header cwd 改成远端）。
		payload := local
		if rewritten, ok := sessionfile.RewriteHeaderCwd(local, remoteCwd); ok {
			payload = rewritten
		}
		dir := filepath.Dir(remotePath)
		if perr := c.PutFile(ctx, dir, filepath.Base(remotePath), payload, 0o644); perr != nil {
			logf.Printf("SESSION-RECONCILE-PUSH-ERR %v", perr)
		}
	case sessionfile.MergeDiverged:
		// 真并发：写合并结果到本地 + 落 .conflict 供审计告警。
		payload := m.Merged
		if rewritten, ok := sessionfile.RewriteHeaderCwd(m.Merged, cwd); ok {
			payload = rewritten
		}
		if werr := sessionfile.WriteLocal(plan.LocalPath, payload); werr != nil {
			logf.Printf("SESSION-RECONCILE-WRITE-ERR %v", werr)
		}
		conflictPath := plan.LocalPath + ".conflict"
		var cb bytes.Buffer
		cb.WriteString("=== session file diverged; both tails preserved ===\n")
		cb.WriteString("--- local tail ---\n")
		cb.Write(m.LocalTail)
		cb.WriteString("\n--- remote tail ---\n")
		cb.Write(m.RemoteTail)
		if werr := sessionfile.WriteLocal(conflictPath, cb.Bytes()); werr == nil {
			logf.Printf("SESSION-RECONCILE-CONFLICT wrote %s", conflictPath)
		}
	case sessionfile.MergeConflict:
		logf.Printf("SESSION-RECONCILE-CONFLICT different session ids, skipped")
	}
}

// startHeartbeat 在长会话期间定期落一条活动事件，让 dash 的会话视图能持续
// 看到"运行中"的会话（否则 START/CONNECT 会被尾部截断挤掉，只剩已结束的）。
// 默认 20s，BRIDGE_HEARTBEAT=0 关闭。返回的函数用于停止。
func startHeartbeat(logf *logger) func() {
	every, err := strconv.Atoi(envOr("BRIDGE_HEARTBEAT", "20"))
	if err != nil {
		every = 20
	}
	if every <= 0 {
		return func() {}
	}
	stop := make(chan struct{})
	go func() {
		t := time.NewTicker(time.Duration(every) * time.Second)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				logf.event(sessionlog.KindHeartbeat, "", "", 0, false)
			}
		}
	}()
	return func() { close(stop) }
}

// gotSignalOrNil 在不阻塞的前提下返回已收到的终止信号。
func gotSignalOrNil(done <-chan struct{}, sig *os.Signal) os.Signal {
	select {
	case <-done:
		return *sig
	default:
		return nil
	}
}

// remoteOwnershipHint 给“远端目录属主不是执行端 uid”这一类 EACCES 加一句可操作提示。
//
// 这个坑很贵：执行端以 uid=10001 运行，如果宿主 workspace 里某个目录是别的
// uid 建的（例如控制面 uid 1000 的 tar/rsync 留下的），解包报
// `extract: lstat ...: permission denied`，会话启动报
// `fork/exec /usr/bin/env: permission denied`（Go 把 chdir 失败也报成这个），
// 两条日志都完全看不出真实原因是属主。2026-11-23 就是靠人工排查才定位到。
//
// 挂两处：AUTOPUSH-ERR（解包 EACCES 原文）和 DIAL-FAIL（会话启动被拒）。
// DIAL-FAIL 原先挂不了——执行端只回一个 `start_failed`，控制面看不到原文；
// 现在执行端会把原因带在 `start_failed: <cause>` 里回传（见 internal/server
// 的 clipRejectReason），所以这里能真正命中。仍然按原文匹配：命不中就只是一个
// 空串，不会有噪音。
func remoteOwnershipHint(err error) string {
	if err == nil {
		return ""
	}
	return remoteOwnershipHintText(err.Error())
}

// remoteOwnershipHintText 是 remoteOwnershipHint 的字符串版本：
// DIAL-FAIL 手上只有 Result.Reason 这个字符串，没有 error。
func remoteOwnershipHintText(msg string) string {
	if !strings.Contains(strings.ToLower(msg), "permission denied") {
		return ""
	}
	return " 提示：多半是远端工作目录被别的 uid 拥有。执行端默认以 uid 10001 运行，" +
		"在宿主上执行 `chown -R 10001:10001 <远端 workspace>`；" +
		"`BRIDGE_CHOWN_WORK=1` 只在容器以 root 启动时才生效，默认镜像下是空操作。"
}

// parseArgvJSON 解析 agentwrap 透传的原始 argv（JSON 数组）。格式不对就当没给，
// 让调用方继续用当前 argv——回落路径本身不能因为一个环境变量挂掉。
func parseArgvJSON(raw string) []string {
	var a []string
	if err := json.Unmarshal([]byte(raw), &a); err != nil {
		return nil
	}
	return a
}

// execLocal 直接在本机拉起真二进制，保证"分流失败也不中断用户会话"。不返回。
//
// stdin 必须从输入日志的第 0 字节重放：分流决策（探测、推目录）期间已经收到的
// 输入都在里面，直接把 os.Stdin 交给子进程会把这部分吞掉——表现为
// "本地兜底后第一句话丢失"。
func execLocal(logf *logger, bin string, args []string, in *sessionclient.Input, sigCh <-chan os.Signal) {
	logf.Printf("FALLBACK-LOCAL bin=%s", bin)
	cmd := exec.Command(bin, args...)
	// shim 可能被 codeg 直接 SIGKILL；本地 agent 不能变成孤儿继续持有 ACP 管道。
	// 只有 stdin 直接是终端时才不能自成进程组（否则 SIGTTIN 卡死）；从输入日志
	// 重放（in != nil）时子进程读的是管道，可以放心 Setpgid。
	interactive := in == nil && procutil.IsTerminal(os.Stdin)
	cmd.SysProcAttr = procutil.ChildSysProcAttrFor(interactive)
	if ca := agentenv.LocalCABundle(); ca != "" {
		cmd.Env = agentenv.WithCABundleEnv(os.Environ(), ca)
	}
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if in == nil {
		cmd.Stdin = os.Stdin
	} else {
		pr, pw := io.Pipe()
		cmd.Stdin = pr
		go func() {
			err := in.CopyFrom(in.Base(), pw)
			pw.CloseWithError(err)
		}()
	}
	if err := cmd.Start(); err != nil {
		logf.Printf("LOCAL-ERR %v", err)
		os.Exit(127)
	}
	// 我们接管了终止信号，就得负责转交给子进程，否则上游杀不掉本地会话。
	if sigCh != nil {
		go func() {
			for sig := range sigCh {
				if s, ok := sig.(syscall.Signal); ok {
					_ = procutil.SignalChild(cmd.Process.Pid, !interactive, s)
				}
			}
		}()
	}
	if err := cmd.Wait(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			if ws, ok := ee.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
				os.Exit(128 + int(ws.Signal()))
			}
			os.Exit(ee.ExitCode())
		}
		logf.Printf("LOCAL-ERR %v", err)
		os.Exit(127)
	}
	os.Exit(0)
}

// caShellScript 在远端 shell 里选第一个存在的系统 CA，导出给 Node/OpenSSL，
// 然后 exec 原始 argv。放在远端执行，绕开 fs API 的 workspace 限制。
//
// 注入面：这是固定脚本，不含任何插值；原始 argv 以 "$@" 传入（见
// remoteEnvArgv），不在脚本里拼接。改动它时禁止引入变量拼接。
const caShellScript = `for f in /etc/ssl/certs/ca-certificates.crt /etc/ssl/cert.pem /etc/pki/tls/certs/ca-bundle.crt /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem /etc/ssl/ca-bundle.pem; do if [ -f "$f" ]; then export NODE_EXTRA_CA_CERTS="$f"; export SSL_CERT_FILE="$f"; break; fi; done; exec "$@"`

// remoteEnvArgv 在远端 argv 前加 /bin/sh，由远端 shell 注入系统 CA 以及控制面
// 已有的 Node 资源参数（NODE_OPTIONS/UV_THREADPOOL_SIZE）。
//
// 不再用 /usr/bin/env 做前缀：有的执行端镜像里它是 busybox 软链，权限/exec 位
// 异常时会报 `fork/exec /usr/bin/env: permission denied`（这个报错又常与 chdir
// EACCES 混淆）。改用一定存在的 /bin/sh，先 export 再 exec，语义等价。
//
// 注入面：export 的键名是写死的白名单（NODE_OPTIONS/UV_THREADPOOL_SIZE），
// 值（控制面进程环境，运维可控）一律经 shSingleQuote 转义；其余 argv 原样
// 追加在 "sh" 之后，不进脚本正文。调用方禁止往脚本里拼用户输入。
func remoteEnvArgv(argv []string) []string {
	var script strings.Builder
	for _, k := range []string{"NODE_OPTIONS", "UV_THREADPOOL_SIZE"} {
		if v := os.Getenv(k); v != "" {
			script.WriteString("export ")
			script.WriteString(k)
			script.WriteString("=")
			script.WriteString(shSingleQuote(v))
			script.WriteString("; ")
		}
	}
	script.WriteString(caShellScript)
	out := []string{"/bin/sh", "-c", script.String(), "sh"}
	out = append(out, argv...)
	return out
}

// shSingleQuote 把值安全地放进 POSIX sh 的单引号里（' -> '\”）。
// 凡是拼进远端 `sh -c` 脚本的值都须过它；禁止直接拼原始值。
func shSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// backendConfigured 判断名字是否在配置里（含 local）。
func backendConfigured(rt *router.Router, name string) bool {
	for _, b := range rt.Config().Backends {
		if b.Name == name {
			return true
		}
	}
	return false
}

// pinCandidates 只保留被钉住的后端；它暂时不在线时等待一会儿（执行端可能正在重连）。
// 等待期间不碰其他后端：放置是硬约束，宁可失败也不悄悄换地方跑。
func pinCandidates(rt *router.Router, ctx context.Context, name string, logf *logger) []client.Backend {
	wait := time.Duration(atoiOr(envOr("BRIDGE_PLACEMENT_WAIT", "30"), 30)) * time.Second
	deadline := time.Now().Add(wait)
	for {
		rt.Invalidate(name)
		var out []client.Backend
		for _, b := range append(rt.Candidates(ctx, true), rt.QueuedCandidates(ctx, true)...) {
			if b.Name == name {
				out = append(out, b)
			}
		}
		if len(out) > 0 || time.Now().After(deadline) {
			return out
		}
		logf.Printf("PLACEMENT-WAIT backend=%s 尚未就绪，1s 后重试", name)
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(time.Second):
		}
	}
}

func namesOf(bs []client.Backend) []string {
	out := make([]string, len(bs))
	for i, b := range bs {
		out[i] = b.Name
	}
	return out
}

// hasRemote 判断候选里是否有非本地后端。
func hasRemote(cands []client.Backend) bool {
	for _, b := range cands {
		if !b.Local {
			return true
		}
	}
	return false
}

// remoteAgentDir 选出执行端 pi 的配置目录。
//
// 优先级：显式环境变量 > 执行端 health 上报 > 从 child_home 推导 > /tmp。
// 旧执行端 health 没有这些字段，自然回退 /tmp，与旧行为一致；新执行端
// -child-home 改到持久盘时，health 会带回真实路径，避免配置推错目录。
func remoteAgentDir(h client.Health) string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_REMOTE_AGENT_DIR")); v != "" {
		return filepath.Clean(v)
	}
	if v := strings.TrimSpace(h.PiAgentDir); v != "" && filepath.IsAbs(v) {
		return filepath.Clean(v)
	}
	if v := strings.TrimSpace(h.ChildHome); v != "" && filepath.IsAbs(v) {
		return filepath.Join(filepath.Clean(v), ".pi", "agent")
	}
	return "/tmp/.pi/agent"
}

// remoteSessionsDir 选出执行端 pi 的 sessions 根。
func remoteSessionsDir(h client.Health) string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_REMOTE_SESSION_DIR")); v != "" {
		return filepath.Clean(v)
	}
	if v := strings.TrimSpace(h.PiSessionDir); v != "" && filepath.IsAbs(v) {
		return filepath.Clean(v)
	}
	return filepath.Join(remoteAgentDir(h), "sessions")
}

// remoteSessionHome 是磁盘回收要看的执行端 HOME；拿不到就回退 /tmp。
func remoteSessionHome(h client.Health) string {
	if v := strings.TrimSpace(h.ChildHome); v != "" && filepath.IsAbs(v) {
		return filepath.Clean(v)
	}
	return "/tmp"
}

// ensurePiAuth 把控制面的 pi 配置（auth.json / models.json）同步到执行端。
//
// 判据必须是「内容是否一致」而不是「目录里条目够不够」：后者只在首次部署时
// 成立，之后控制面改了模型配置（例如补 compat 字段）执行端永远拿不到旧副本，
// 表现为配置改完不生效、只能手工 docker cp。
//
// remoteDir 由调用方按后端 health 计算（见 remoteAgentDir），不再假设 /tmp。
func ensurePiAuth(ctx context.Context, c *client.Client, remoteDir string, logf *logger) {
	home := os.Getenv("HOME")
	if home == "" {
		if u, err := user.Current(); err == nil {
			home = u.HomeDir
		}
	}
	if home == "" {
		return
	}
	if remoteDir == "" {
		remoteDir = "/tmp/.pi/agent"
	}
	files := []string{"auth.json", "models.json"}

	for _, name := range files {
		data, err := os.ReadFile(filepath.Join(home, ".pi", "agent", name))
		if err != nil {
			continue
		}
		if cur, gerr := c.GetFile(ctx, remoteDir+"/"+name); gerr == nil && bytes.Equal(cur, data) {
			continue
		}
		if err := c.PutFile(ctx, remoteDir, name, data, 0o600); err != nil {
			logf.Printf("AUTH-PUSH-ERR %s: %v", name, err)
			return
		}
		logf.Printf("AUTH-PUSH %s bytes=%d", name, len(data))
	}
}

// dirSizeExceeds 估算目录体积，超过 limit 立即返回，避免遍历巨大目录。
func dirSizeExceeds(dir string, limit int64) (int64, bool) {
	var total int64
	filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil || info == nil {
			return nil
		}
		if info.IsDir() {
			switch info.Name() {
			case "node_modules", ".git", "dist", ".next", ".cache", "__pycache__", ".venv", "venv":
				return filepath.SkipDir
			}
			return nil
		}
		total += info.Size()
		if total > limit {
			return io.EOF // 提前终止
		}
		return nil
	})
	return total, total > limit
}

// resumeWaitBudget 决定断线后最多重连多久。
//
// 两边必须对齐：执行端会先把会话冻结（grace + suspend TTL）再销毁，客户端在这个
// 窗口内重连就能接回原来的进程。默认直接取执行端声明的完整窗口（当前 90s + 30m），
// 而不是写死 10 分钟——否则执行端明明还冻着，客户端先放弃了，用户看到仍是“会话没了”。
// BRIDGE_RESUME_MAX_WAIT_S 可显式调小/调大，但不会超过执行端自己也认为会话活着的窗口。
// maxResumeSeconds 是 time.Duration 能安全容纳的秒数上界。
// 执行端上报的 grace/TTL 是未经签名校验的 health 字段（只影响本机等待），
// 必须防止异常值相加后 int64/duration 溢出，反而把等待压成 0 或负数。
const maxResumeSeconds int64 = int64((1<<63 - 1) / int64(time.Second))

func resumeWaitBudget(h *client.Health) time.Duration {
	def := int64(600)
	window := int64(0)
	if h != nil {
		window = addResumeSeconds(window, int64(h.SessionGraceS))
		window = addResumeSeconds(window, int64(h.SessionSuspendTTLS))
	}
	if window > 0 {
		def = window
	}
	sec, err := strconv.ParseInt(envOr("BRIDGE_RESUME_MAX_WAIT_S", strconv.FormatInt(def, 10)), 10, 64)
	if err != nil || sec <= 0 {
		sec = def
	}
	if window > 0 && sec > window {
		sec = window
	}
	if sec > maxResumeSeconds {
		sec = maxResumeSeconds
	}
	return time.Duration(sec) * time.Second
}

// addResumeSeconds 做饱和加法：异常大的 health 不能让窗口回绕。
func addResumeSeconds(window, add int64) int64 {
	if add <= 0 {
		return window
	}
	if window > maxResumeSeconds-add {
		return maxResumeSeconds
	}
	return window + add
}

func atoiOr(s string, def int) int {
	n, err := strconv.Atoi(s)
	if err != nil || n <= 0 {
		return def
	}
	return n
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func defaultConfigPath() string {
	if v := os.Getenv("BRIDGE_CONFIG"); v != "" {
		return v
	}
	if u, err := user.Current(); err == nil && u.HomeDir != "" {
		return filepath.Join(u.HomeDir, ".config", "bridge", "backends.json")
	}
	return "/etc/bridge/backends.json"
}

func defaultLogPath() string {
	if u, err := user.Current(); err == nil && u.HomeDir != "" {
		return filepath.Join(u.HomeDir, ".local", "state", "bridge", "shim.log")
	}
	return "/tmp/bridge-shim.log"
}

// logger 只写文件或 stderr，永不写 stdout。
type logger struct {
	f    *os.File
	sess *sessionlog.Writer // 会话事件写入器（可选，nil-safe）
}

// event 记一条会话生命周期事件。Writer 为 nil 时是 no-op。
func (l *logger) event(kind, backend, reason string, code int, fail bool) {
	if l == nil {
		return
	}
	l.sess.Emit(kind, backend, reason, code, fail)
}

func newLogger() *logger {
	path := envOr("BRIDGE_LOG", defaultLogPath())
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return &logger{}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return &logger{}
	}
	return &logger{f: f}
}

func (l *logger) Printf(format string, a ...any) {
	line := fmt.Sprintf("%s ", time.Now().Format("15:04:05.000")) + fmt.Sprintf(format, a...)
	if l.f != nil {
		fmt.Fprintln(l.f, line)
		return
	}
	fmt.Fprintln(os.Stderr, line)
}

func (l *logger) Close() {
	if l.f != nil {
		l.f.Close()
	}
}

// markActive 写活跃标记供外部空闲控制器判断。
// 沿用旧格式 "pid ts"，保持与既有 guard 脚本兼容。
func markActive(logf *logger) func() {
	path := os.Getenv("BRIDGE_MARK")
	if path == "" {
		return func() {}
	}
	line := fmt.Sprintf("%d %d\n", os.Getpid(), time.Now().Unix())
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return func() {}
	}
	f.WriteString(line)
	f.Close()
	return func() {
		data, err := os.ReadFile(path)
		if err != nil {
			return
		}
		var keep []byte
		for _, l := range splitLines(data) {
			if len(l) == 0 {
				continue
			}
			if hasPrefixPID(l, os.Getpid()) {
				continue
			}
			keep = append(keep, l...)
			keep = append(keep, '\n')
		}
		os.WriteFile(path, keep, 0o644)
	}
}

func splitLines(b []byte) [][]byte {
	var out [][]byte
	start := 0
	for i := 0; i < len(b); i++ {
		if b[i] == '\n' {
			out = append(out, b[start:i])
			start = i + 1
		}
	}
	if start < len(b) {
		out = append(out, b[start:])
	}
	return out
}

func hasPrefixPID(line []byte, pid int) bool {
	want := []byte(fmt.Sprintf("%d ", pid))
	if len(line) < len(want) {
		return false
	}
	for i := range want {
		if line[i] != want[i] {
			return false
		}
	}
	return true
}

// sanitizeArgsForLog 隐藏 argv 里的 MCP 配置/密钥。
// --mcp-config 的 JSON 里带 codeg-mcp 的 token；日志文件必须 0600 且不落明文。
func sanitizeArgsForLog(args []string) []string {
	out := append([]string(nil), args...)
	for i := 0; i < len(out); i++ {
		a := out[i]
		switch {
		case a == "--mcp-config" || a == "--settings" || a == "--token":
			if i+1 < len(out) {
				out[i+1] = "<redacted>"
				i++
			}
		case strings.HasPrefix(a, "--mcp-config="):
			out[i] = "--mcp-config=<redacted>"
		case strings.HasPrefix(a, "--settings="):
			out[i] = "--settings=<redacted>"
		case strings.HasPrefix(a, "--token="):
			out[i] = "--token=<redacted>"
		}
	}
	return out
}

// isColabBackend 判断一个后端是否是临时 runtime。配置里的 kind 是显式声明，
// 执行端 health 里的 runtime_kind 是自报兜底：两者任一命中即可。
func isColabBackend(rt *router.Router, b client.Backend) bool {
	if strings.EqualFold(strings.TrimSpace(b.Kind), "colab") {
		return true
	}
	if h, ok := rt.Cached(b.Name); ok {
		return strings.EqualFold(strings.TrimSpace(h.RuntimeKind), "colab")
	}
	return false
}
