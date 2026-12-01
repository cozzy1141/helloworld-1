package main

// 跨租约会话迁移（ROOTFIX-L3）。
//
// 场景：codeg 侧一条 ACP 会话正在跑，执行端（Colab runtime）被突然回收——
// 1006 断开、同租约 resume 也判死（resume_expired）。以前 acp-remote 直接
// stepFatal，codeg 上就是一条 cancelled 的空壳。
//
// 现在：会话文件与 git 快照已经持续同步在控制面（见 session_sync.go），
// 于是可以换一条健康租约，把「会话文件 + 工作区 + git 状态」推过去，在新
// adapter 上 initialize + session/load 重建同一条 ACP 会话，然后继续把
// codeg 的字节流转发过去。对 codeg 来说 sessionId/trace/external_id 都没变，
// 会话继续跑。
//
// 预算是硬的：总时长 10 分钟、最多 3 条租约；只有预算耗尽才 fatal。
// BRIDGE_SESSION_MIGRATE=0 退回旧行为（传输死亡即致命）。
//
// 边界：不重放旧租约上已发出的 stdin（新 adapter 是全新进程，重放
// initialize/session/new 会造成重复响应与重复建会话）；被打断的终端命令
// 按「命令中断」处理，不伪造结果。

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/piauth"
	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/procsample"
	"github.com/stickland1101/bridge/internal/proto"
	"github.com/stickland1101/bridge/internal/sched"
	"github.com/stickland1101/bridge/internal/sessionclient"
	"github.com/stickland1101/bridge/internal/sessionfile"
	"github.com/stickland1101/bridge/internal/sessionlog"
)

// migrationConfig 是迁移的预算参数（env 可覆盖，便于灰度/回滚）。
type migrationConfig struct {
	enabled   bool
	total     time.Duration // 总预算
	maxLeases int           // 最多换几条租约
	recheck   time.Duration // 没有健康租约时的再准入周期
	// takeoverAttempts 是同一目标租约上 session/load 超时/传输错误的重试次数。
	// 以前一次 i/o timeout 就换租约（colab-d 19005），白烧一条租约；
	// 单次超时很可能是目标端瞬间卡顿，预算内重试一次比换端便宜。
	takeoverAttempts int
	takeoverDelay    time.Duration
}

func migrationConfigFromEnv() migrationConfig {
	c := migrationConfig{
		enabled:   true,
		total:     10 * time.Minute,
		maxLeases: 3,
		recheck:   15 * time.Second,
		// 2 次 = 首次 + 1 次重试；每次 session/load 上限 120s，仍在 10m 总预算内。
		takeoverAttempts: 2,
		takeoverDelay:    3 * time.Second,
	}
	if v := strings.TrimSpace(os.Getenv("BRIDGE_SESSION_MIGRATE")); v == "0" || strings.EqualFold(v, "off") || strings.EqualFold(v, "false") {
		c.enabled = false
	}
	if d := durationEnv("BRIDGE_SESSION_MIGRATE_BUDGET"); d > 0 {
		c.total = d
	}
	if n := atoiOrTolerant(envOr("BRIDGE_SESSION_MIGRATE_LEASES", "3"), 3); n > 0 {
		c.maxLeases = n
	}
	if d := durationEnv("BRIDGE_SESSION_MIGRATE_RECHECK"); d > 0 {
		c.recheck = d
	}
	if n := atoiOrTolerant(envOr("BRIDGE_SESSION_MIGRATE_TAKEOVER_ATTEMPTS", "2"), 2); n > 0 {
		c.takeoverAttempts = n
	}
	if d := durationEnv("BRIDGE_SESSION_MIGRATE_TAKEOVER_DELAY"); d > 0 {
		c.takeoverDelay = d
	}
	return c
}

// takeoverRetryable 判断 session/load 失败是否是「目标端暂时卡住」类。
// adapter 明确拒绝（unknown sessionId 等）不重试，避免把预算烧在坏文件上。
func takeoverRetryable(reason string) bool {
	r := strings.ToLower(reason)
	if !strings.Contains(r, "takeover failed") {
		return false
	}
	for _, needle := range []string{"i/o timeout", "等待响应超时", "unexpected eof", "connection reset", "use of closed", "broken pipe"} {
		if strings.Contains(r, needle) {
			return true
		}
	}
	return false
}

func durationEnv(key string) time.Duration {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return 0
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		return 0
	}
	return d
}

// migrationOn 表示是否启用跨租约迁移。
func (r *acpRunner) migrationOn() bool {
	return migrationConfigFromEnv().enabled
}

// leaseKey 是一条租约的唯一标识（迁移时不能回到已用过的那条）。
func leaseKey(t preflight.Target) string {
	if t.Lease.Backend != "" {
		return "lease:" + t.Lease.Backend
	}
	return "backend:" + t.Backend.Name
}

// currentBackend 返回当前会话实际所在的后端名（迁移后 targets[i] 会过期）。
func (r *acpRunner) currentBackend(targets []preflight.Target, i int) string {
	r.dispatchMu.Lock()
	b := r.backend
	r.dispatchMu.Unlock()
	if b != "" {
		return b
	}
	if i >= 0 && i < len(targets) {
		return targets[i].Backend.Name
	}
	return ""
}

// migrateEvent 写一条迁移事件（sessionlog + tasklog + stderr）。
//
// 可视性是 spec 的硬要求：出问题时必须能一眼看出「哪条会话、从哪条租约迁到
// 哪条、花了多久、成不成」。
func (r *acpRunner) migrateEvent(phase, from, to string, dur time.Duration, result string, fail bool) {
	detail := fmt.Sprintf("migrate phase=%s from=%s to=%s dur=%s result=%s",
		phase, from, to, dur.Round(time.Millisecond), result)
	r.sessionEvent(sessionlog.KindMigrate, detail, fail)
	if r.appendTask != nil {
		rec := r.rec
		rec.Phase = "migrate"
		rec.Backend = to
		rec.FallbackFrom = from
		rec.Reason = detail
		rec.DurMS = dur.Milliseconds()
		rec.ErrorCode = result
		if fail {
			rec.Error = detail
		} else {
			rec.Error = ""
		}
		r.appendTask(rec)
	}
	fmt.Fprintf(os.Stderr, "[acp-remote] trace=%s MIGRATE phase=%s from=%s to=%s dur=%s result=%s\n",
		r.cfg.trace, phase, from, to, dur.Round(time.Millisecond), result)
}

// migrationTarget 选一条健康租约（排除已用过的），preflight 拒绝时每
// recheck 周期重试，直到预算耗尽。
func (r *acpRunner) migrationTarget(deadline time.Time, tried map[string]bool, recheck time.Duration) (preflight.Target, bool) {
	opts := r.opts
	opts.Want = ""
	for {
		var targets []preflight.Target
		if r.admitFn != nil {
			targets = r.admitFn(opts)
		} else {
			targets, _ = remoteTargets(r.cfg.rt, r.ctx, "", opts, true, r.cfg.trace)
		}
		if len(targets) > 0 {
			sel := -1
			for i, t := range targets {
				if tried[leaseKey(t)] {
					continue
				}
				sel = i
				break
			}
			// ROOTFIX-L3FIX2：本次 Choose 最多记一笔预留，只有被选中的落点
			// 能承接它；其余（已被试过的租约、或直接被拒的排列）一律交还，
			// 不能把预留挂在弃用的目标上靠 TTL 兜底。
			for i, t := range targets {
				if i != sel {
					r.discardInflight(t.Inflight)
				}
			}
			if sel >= 0 {
				return targets[sel], true
			}
		} else if r.cfg.rt != nil {
			for _, b := range r.cfg.rt.Config().Backends {
				r.cfg.rt.Invalidate(b.Name)
			}
		}
		if time.Now().Add(recheck).After(deadline) {
			return preflight.Target{}, false
		}
		r.logf("MIGRATE-ADMIT-WAIT trace=%s 无健康租约，%s 后重试", r.cfg.trace, recheck)
		select {
		case <-r.ctx.Done():
			return preflight.Target{}, false
		case <-time.After(recheck):
		}
	}
}

// prepareMigrationLease 把新租约准备到「可以建会话」：目录、工作区、认证、
// 环境下发。与 runTargets 的候选准备保持同一套动作，只是不重跑探针。
func (r *acpRunner) prepareMigrationLease(ctx context.Context, target preflight.Target) (*client.Client, []string, string, error) {
	b := target.Backend
	if direct, ok := leaseDirectURL(r.f.cfgPath, target.Lease.Backend); ok && direct != b.URL {
		b.URL = direct
		b.FallbackURL = ""
	}
	c := client.New(b)
	c.StickyTrace = envFileTrace(r.cfg.trace)
	r.activeClient.Store(c)
	if err := ensureRemoteDir(ctx, c, r.cfg.remoteCwd); err != nil {
		return c, nil, "", fmt.Errorf("mkdir remote cwd: %w", err)
	}
	if err := r.forcePushWorkspace(ctx, c); err != nil {
		return c, nil, "", fmt.Errorf("workspace push: %w", err)
	}
	if r.cfg.rt != nil && r.cfg.rt.Config().SyncPiAuth && sched.Class(r.cfg.agent) == "pi" {
		piauth.SyncAll(ctx, c, piauth.RemoteAgentDir(target.Health), "", r.logf)
	}
	argv, envPath, err := buildArgv(ctx, c, r.f.adapter, r.f.adapterArgs, r.envPairs, r.f.envFile, r.cfg.trace)
	if err != nil {
		return c, nil, "", fmt.Errorf("env upload: %w", err)
	}
	return c, argv, envPath, nil
}

// migrateSession 在租约级传输死亡后把会话迁到健康租约继续跑。
//
// 返回 (最终结果, 最终 client, fatal)。fatal 非空表示预算耗尽——此时任务
// 记录已写、调用方直接返回 fatal 文案。
func (r *acpRunner) migrateSession(src *client.Client, res sessionclient.Result, targets []preflight.Target, i int) (sessionclient.Result, *client.Client, *stepResult) {
	cfg := migrationConfigFromEnv()
	srcName := r.currentBackend(targets, i)
	start := time.Now()
	deadline := start.Add(cfg.total)
	tried := map[string]bool{}
	if i >= 0 && i < len(targets) {
		tried[leaseKey(targets[i])] = true
	}
	r.mgr.NoteRemoteFailure(srcName, res.Reason)
	r.logf("MIGRATE-START trace=%s from=%s reason=%s code=%s budget=%s leases=%d",
		r.cfg.trace, srcName, res.Reason, res.ErrorCode, cfg.total, cfg.maxLeases)
	r.migrateEvent("start", srcName, "", 0, res.ErrorCode, false)

	cur, curName := src, srcName
	last := res
	// 源租约的会话已死，它占的那笔池内在途预留先交还（会话已不在它上面）。
	r.inflight.releaseAll()
	for leases := 0; leases < cfg.maxLeases; leases++ {
		if time.Now().After(deadline) || r.ctx.Err() != nil {
			break
		}
		if !r.migrationOn() {
			r.logf("MIGRATE-OFF trace=%s（迁移被开关关闭，按老语义结束）", r.cfg.trace)
			break
		}
		// 上一轮（或迁移前）的预留已随换租约作废：改选前先交还，避免重选时叠加。
		r.inflight.releaseAll()
		target, ok := r.migrationTarget(deadline, tried, cfg.recheck)
		if !ok {
			break
		}
		// 接手新租约的预留：绑定成功（OnWelcome）/失败/再改选都会交还。
		r.inflight.holdTarget(target)
		tried[leaseKey(target)] = true
		tgtName := target.Backend.Name
		if target.Lease.Backend != "" {
			tgtName = target.Lease.Backend
		}
		step := time.Now()
		c, argv, envPath, err := r.prepareMigrationLease(r.ctx, target)
		if err != nil {
			r.logf("MIGRATE-PREPARE-ERR trace=%s to=%s err=%v", r.cfg.trace, tgtName, err)
			r.migrateEvent("prepare", curName, tgtName, time.Since(step), err.Error(), true)
			cur, curName = c, tgtName
			continue
		}
		// 会话文件是迁移的核心：先把它落到新租约的 sessions 根下，
		// 再做 session/load（否则新 adapter 只会回 unknown sessionId）。
		remotePath := ""
		degraded := false
		if s := r.currentSyncer(); s != nil {
			rp, deg, perr := s.pushSession(r.ctx, c, r.cfg.remoteCwd)
			if perr != nil {
				r.logf("MIGRATE-SESSION-PUSH-ERR trace=%s to=%s err=%v", r.cfg.trace, tgtName, perr)
				r.migrateEvent("push-session", curName, tgtName, time.Since(step), perr.Error(), true)
				cleanupEnvFile(c, envPath)
				cur, curName = c, tgtName
				continue
			}
			remotePath = rp
			degraded = deg
			r.logf("MIGRATE-SESSION-PUSH trace=%s to=%s path=%s degraded=%v", r.cfg.trace, tgtName, remotePath, degraded)
			if degraded {
				r.logf("MIGRATE-DEGRADED trace=%s reason=no_session_file action=empty_session+replay sid=%s", r.cfg.trace, r.currentSID())
				r.migrateEvent("degraded", curName, tgtName, time.Since(step), "no_session_file: empty session + replay", false)
			}
		}
		// 尾部是不是停在一个被传输死亡打断的 turn？只在这种情况补 continue；
		// 正常完成的 turn 绝不重放（防止同一 prompt 双执行）。
		resume := r.migrationResumeInfo(degraded)
		if resume.needed {
			r.logf("MIGRATE-RESUME-NEEDED trace=%s reason=%s degraded=%v", r.cfg.trace, resume.reason, degraded)
		} else {
			r.logf("MIGRATE-RESUME-SKIP trace=%s reason=tail_complete", r.cfg.trace)
		}
		r.applyGitSnapshot(r.ctx, c, tgtName)

		// session/load 的 i/o timeout 先在同一租约上重试：换租约要重新推工作区，
		// 代价远高于一次 load 重试（colab-d 19005 一次超时即换端）。
		var mres sessionclient.Result
		var mc *client.Client
		for attempt := 1; attempt <= cfg.takeoverAttempts; attempt++ {
			mres, mc = r.runMigratedSession(r.ctx, c, argv, envPath, tgtName, resume)
			if mres.Exited || !mres.Migratable || !takeoverRetryable(mres.Reason) || attempt >= cfg.takeoverAttempts {
				break
			}
			if time.Now().Add(cfg.takeoverDelay).After(deadline) || r.ctx.Err() != nil {
				break
			}
			r.logf("MIGRATE-TAKEOVER-RETRY trace=%s to=%s attempt=%d/%d reason=%s", r.cfg.trace, tgtName, attempt, cfg.takeoverAttempts, mres.Reason)
			r.migrateEvent("takeover-retry", curName, tgtName, time.Since(step), fmt.Sprintf("attempt %d/%d", attempt, cfg.takeoverAttempts), false)
			t := time.NewTimer(cfg.takeoverDelay)
			select {
			case <-r.ctx.Done():
				t.Stop()
			case <-t.C:
			}
		}
		cleanupEnvFile(c, envPath)
		if mres.Exited || !mres.Migratable {
			r.mgr.NoteRemoteSuccess(tgtName)
			r.logf("MIGRATE-OK trace=%s from=%s to=%s dur=%s exited=%v code=%d",
				r.cfg.trace, srcName, tgtName, time.Since(start), mres.Exited, mres.Code)
			r.migrateEvent("done", curName, tgtName, time.Since(step), "resumed", false)
			if s := r.currentSyncer(); s != nil {
				s.rebind()
				s.syncOnce("migrated")
			}
			r.inflight.releaseAll()
			return mres, mc, nil
		}
		// 新租约也死了：继续换（预算内），源租约变成这一条。
		r.logf("MIGRATE-DEAD trace=%s to=%s reason=%s code=%s", r.cfg.trace, tgtName, mres.Reason, mres.ErrorCode)
		r.migrateEvent("died", curName, tgtName, time.Since(step), mres.ErrorCode, true)
		r.mgr.NoteRemoteFailure(tgtName, mres.Reason)
		cur, curName, last = mc, tgtName, mres
	}
	r.logf("MIGRATE-EXHAUSTED trace=%s from=%s dur=%s", r.cfg.trace, srcName, time.Since(start))
	r.migrateEvent("exhausted", srcName, "", time.Since(start), "budget_exhausted", true)
	msg := fmt.Sprintf("会话迁移预算耗尽（%s/最多 %d 条租约）：%s (error_code=%s backend=%s trace=%s)",
		cfg.total, cfg.maxLeases, last.Reason, last.ErrorCode, curName, r.cfg.trace)
	r.endTask(1, msg)
	return last, cur, &stepResult{action: stepFatal, code: 1, fatal: msg}
}

// forcePushWorkspace 把本地工作区对齐到新租约（迁移专用）。
//
// 新租约通常是空的，必须先看清单：已经一致就跳过（大工作区不必每迁一次
// 重推一遍），不一致/缺失/读不到就推。
func (r *acpRunner) forcePushWorkspace(ctx context.Context, c *client.Client) error {
	if need, _, _, err := workspaceNeedsSync(ctx, c, r.cfg.localCwd, r.cfg.remoteCwd); err == nil && !need {
		r.logf("MIGRATE-WORKSPACE-SKIP trace=%s（目标工作区清单已一致）", r.cfg.trace)
		return nil
	}
	local, err := buildLocalWorkspaceManifest(r.cfg.localCwd)
	if err != nil {
		return err
	}
	var max int64
	if r.f.syncMaxMB > 0 {
		max = r.f.syncMaxMB << 20
		if size, szErr := localDirSize(r.cfg.localCwd); szErr == nil && size > max {
			return fmt.Errorf("本地目录 %dMB 超过 -sync-max-mb=%d", (size+(1<<20)-1)>>20, r.f.syncMaxMB)
		}
	}
	sctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	if _, err := c.PushDirBuffered(sctx, r.cfg.localCwd, r.cfg.remoteCwd, max); err != nil {
		return err
	}
	if err := publishWorkspaceManifest(ctx, c, r.cfg.remoteCwd, local); err != nil {
		return err
	}
	return verifyRemoteWorkspace(ctx, c, r.cfg.remoteCwd, local)
}

// applyGitSnapshot 把控制面的 git 状态对齐到新租约。
//
// 工作区 tar 不带 .git（避免把历史推来推去），所以：
//   - 新租约上已有同一 HEAD 的仓库（共享卷/已 clone）：把未提交 diff
//     `git apply` 上去，保证未提交改动不丢；
//   - 没有 .git：未提交内容已随 tar 到位，只记日志（历史不在本次范围）。
func (r *acpRunner) applyGitSnapshot(ctx context.Context, c *client.Client, lease string) {
	s := r.currentSyncer()
	if s == nil {
		return
	}
	s.mu.Lock()
	snap := s.lastGit
	s.mu.Unlock()
	if snap == nil || snap.Head == "" {
		return
	}
	hasGit := false
	if code, err := c.Exec(ctx, client.ExecReq{
		Argv: []string{"/bin/sh", "-c", `[ -d "$1/.git" ]`, "sh", r.cfg.remoteCwd},
		Cwd:  "/tmp", TimeoutS: 15,
	}, nil); err == nil && code == 0 {
		hasGit = true
	}
	if !hasGit {
		r.logf("MIGRATE-GIT-SKIP lease=%s head=%s dirty=%v（目标工作区无 .git，未提交内容已随工作区同步）",
			lease, short12(snap.Head), snap.Dirty)
		return
	}
	if snap.Diff != "" && !snap.Truncated {
		dir := r.cfg.remoteCwd
		path := fmt.Sprintf("/tmp/bridge-migrate-%s.patch", r.cfg.trace)
		if err := c.PutFile(ctx, "/tmp", strings.TrimPrefix(path, "/tmp/"), []byte(snap.Diff), 0o600); err != nil {
			r.logf("MIGRATE-GIT-PUSH-ERR lease=%s err=%v", lease, err)
			return
		}
		code, err := c.Exec(ctx, client.ExecReq{
			Argv: []string{"/bin/sh", "-c", `git -C "$1" apply --whitespace=nowarn "$2"`, "sh", dir, path},
			Cwd:  "/tmp", TimeoutS: 60,
		}, nil)
		if err != nil || code != 0 {
			r.logf("MIGRATE-GIT-APPLY-ERR lease=%s code=%d err=%v", lease, code, err)
		} else {
			r.logf("MIGRATE-GIT-APPLY lease=%s head=%s bytes=%d", lease, short12(snap.Head), len(snap.Diff))
		}
	}
}

// migrationResume 是「迁移后是否需要补 continue prompt」的判定结果。
type migrationResume struct {
	needed   bool
	reason   string
	degraded bool
}

// migrationResumeInfo 读控制面会话文件的尾部，判断旧 turn 是否被死亡打断。
// degraded（push 时连文件都没有）一律需要继续：空会话里没有任何历史，
// 不补 prompt 的话 codeg 会永远停在 in_progress。
func (r *acpRunner) migrationResumeInfo(degraded bool) migrationResume {
	out := migrationResume{degraded: degraded}
	if !r.promptInFlight() {
		return out
	}
	s := r.currentSyncer()
	if s == nil {
		return out
	}
	s.mu.Lock()
	local := s.localPath
	s.mu.Unlock()
	data, err := os.ReadFile(local)
	if err != nil {
		out.needed = true
		out.reason = "no_local_file"
		return out
	}
	if !sessionfile.HasMessages(data) {
		out.needed = true
		out.reason = "empty_transcript"
		return out
	}
	if interrupted, why := sessionfile.TailInterrupted(data); interrupted {
		out.needed = true
		out.reason = why
	}
	return out
}

func (r *acpRunner) promptInFlight() bool {
	r.dispatchMu.Lock()
	defer r.dispatchMu.Unlock()
	return r.promptForwarded
}

func (r *acpRunner) lastPromptSnapshot() string {
	r.dispatchMu.Lock()
	defer r.dispatchMu.Unlock()
	return r.lastPromptText
}

// runMigratedSession 在新租约上重建 ACP 会话并继续转发。
//
// 与 runSession 的差别：
//   - Takeover：握手后先 initialize + session/load（新 adapter 是全新进程）；
//   - StdinBase：旧租约上已发出的 stdin 不再重放（Rebase 后的绝对偏移）；
//   - 不清理旧租约的 env 文件（对端已经没了，清理由调用方 best-effort 做）。
func (r *acpRunner) runMigratedSession(ctx context.Context, c *client.Client, argv []string, envPath, backend string, resume migrationResume) (sessionclient.Result, *client.Client) {
	r.dispatchMu.Lock()
	r.backend = backend
	r.dispatchMu.Unlock()
	r.peakRSS.Store(0)
	r.remotePID.Store(0)
	initLine := r.captureInitializeLine()
	loadParams := r.captureSessionLoadParams()
	sid := r.currentSID()
	base := r.in.Rebase()
	r.logf("MIGRATE-STDIN-BASE trace=%s base=%d sid=%s", r.cfg.trace, base, sid)

	stopSample := make(chan struct{})
	pidCh := make(chan int, 1)
	go procsample.Sample(ctx, c, pidCh, stopSample, 10*time.Second, r.f.verbose,
		func(format string, args ...any) {
			fmt.Fprintf(os.Stderr, "[acp-remote] trace=%s "+format+"\n",
				append([]any{r.cfg.trace}, args...)...)
		}, &r.peakRSS)
	res := sessionclient.Run(ctx, sessionclient.Config{
		Dial: func(dctx context.Context) (*websocket.Conn, error) {
			return c.SessionResumableTraced(dctx, r.cfg.remoteCwd, argv, r.cfg.trace)
		},
		Resume:  true,
		Backend: backend,
		Input:   r.in,
		Stdout:  r.outWriter,
		Stderr:  io.MultiWriter(os.Stderr, r.errTail),
		Logf:    r.logf,
		Event:   r.sessionEvent,
		OnMeta: func(pid int) {
			r.remotePID.Store(int64(pid))
			select {
			case pidCh <- pid:
			default:
			}
		},
		OnResume: func() { r.onResume("migrated") },
		OnWelcome: func(wel proto.Welcome) {
			// ROOTFIX-L3FIX2：迁移后新租约绑定成功，交还本次改选的预留。
			r.inflight.releaseAll()
			r.dispatchMu.Lock()
			r.welcome = &wel
			r.dispatchMu.Unlock()
		},
		StdinBase:            base,
		MaxAttempts:          1,
		FirstAttempts:        1,
		AbnormalCloseRetries: atoiOrTolerant(envOr("BRIDGE_ABNORMAL_CLOSE_RETRIES", "3"), 3),
		StartRetryAttempts:   atoiOrTolerant(envOr("BRIDGE_START_RETRY_ATTEMPTS", "10"), 10),
		PingEvery:            25 * time.Second,
		Takeover: func(tio sessionclient.TakeoverIO) error {
			if err := r.runTakeover(tio, initLine, loadParams, sid); err != nil {
				return err
			}
			if resume.needed {
				r.resumeInterruptedTurn(resume)
			}
			return nil
		},
	})
	close(stopSample)
	r.activeClient.Store(c)
	if r.flushOut != nil {
		_ = r.flushOut()
	}
	return res, c
}

// captureInitializeLine 从 stdin 日志里取出 codeg 发来的 initialize 请求。
//
// 直接复用 codeg 的原始报文（含 clientCapabilities/mcpServers 等），
// 只把 id 换成迁移专用值，避免与 codeg 的请求 id 混淆。
func (r *acpRunner) captureInitializeLine() []byte {
	if r.in == nil {
		return nil
	}
	stop := make(chan struct{})
	close(stop)
	data, _, err := r.in.Read(0, 4<<20, stop)
	if err != nil {
		return nil
	}
	for _, line := range strings.Split(string(data), "\n") {
		if !strings.Contains(line, `"initialize"`) {
			continue
		}
		var msg map[string]any
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			continue
		}
		if msg["method"] != "initialize" {
			continue
		}
		msg["id"] = "bridge-migrate-init"
		out, err := json.Marshal(msg)
		if err != nil {
			return nil
		}
		return out
	}
	return nil
}

// captureSessionLoadParams 从 stdin 日志里找最近一次 session/new 的 mcpServers，
// session/load 要用同一份 MCP 配置恢复会话（否则工具集对不上）。
func (r *acpRunner) captureSessionLoadParams() json.RawMessage {
	if r.in == nil {
		return nil
	}
	stop := make(chan struct{})
	close(stop)
	data, _, err := r.in.Read(0, 8<<20, stop)
	if err != nil {
		return nil
	}
	var out json.RawMessage
	for _, line := range strings.Split(string(data), "\n") {
		if !strings.Contains(line, `"session/new"`) {
			continue
		}
		var msg struct {
			Params struct {
				McpServers json.RawMessage `json:"mcpServers"`
			} `json:"params"`
		}
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			continue
		}
		if len(msg.Params.McpServers) > 0 {
			out = msg.Params.McpServers
		}
	}
	return out
}

// currentSID 返回 ACP sessionId（= pi 会话文件 header 里的 id）。
func (r *acpRunner) currentSID() string {
	r.dispatchMu.Lock()
	defer r.dispatchMu.Unlock()
	if r.dispatchExternalID != "" {
		return r.dispatchExternalID
	}
	if r.syncer != nil {
		return r.syncer.sid
	}
	return ""
}

// runTakeover 在新 adapter 上重建 ACP 会话。
//
// 顺序与 codeg 首次建会话一致：initialize -> notifications/initialized ->
// session/load。期间 adapter 回放的历史消息全部丢弃：codeg 的 transcript
// 里已经有这些内容，再推一遍会出现重复消息。
func (r *acpRunner) runTakeover(tio sessionclient.TakeoverIO, initLine, mcpServers []byte, sid string) error {
	if sid == "" {
		return fmt.Errorf("缺少 ACP sessionId，无法 session/load")
	}
	if len(initLine) == 0 {
		initLine = []byte(`{"jsonrpc":"2.0","id":"bridge-migrate-init","method":"initialize","params":{"protocolVersion":1}}`)
	}
	if err := tio.WriteLine(initLine); err != nil {
		return fmt.Errorf("initialize 写入失败: %w", err)
	}
	if err := awaitACPResult(tio, "bridge-migrate-init", 60*time.Second); err != nil {
		return fmt.Errorf("initialize: %w", err)
	}
	if err := tio.WriteLine([]byte(`{"jsonrpc":"2.0","method":"notifications/initialized"}`)); err != nil {
		return fmt.Errorf("notifications/initialized 写入失败: %w", err)
	}
	params := map[string]any{"sessionId": sid, "cwd": r.cfg.remoteCwd}
	if len(mcpServers) > 0 {
		var servers any
		if err := json.Unmarshal(mcpServers, &servers); err == nil {
			params["mcpServers"] = servers
		}
	}
	body, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": "bridge-migrate-load", "method": "session/load", "params": params,
	})
	if err != nil {
		return err
	}
	if err := tio.WriteLine(body); err != nil {
		return fmt.Errorf("session/load 写入失败: %w", err)
	}
	if err := awaitACPResult(tio, "bridge-migrate-load", loadTimeout()); err != nil {
		return fmt.Errorf("session/load: %w", err)
	}
	r.logf("MIGRATE-TAKEOVER-OK trace=%s sid=%s", r.cfg.trace, sid)
	return nil
}

// loadTimeout 是 session/load 的单次等待上限；测试可缩短，生产默认 120s。
func loadTimeout() time.Duration {
	if d := durationEnv("BRIDGE_MIGRATE_LOAD_TIMEOUT"); d > 0 {
		return d
	}
	return 120 * time.Second
}

// resumeInterruptedTurn 在 session/load 成功后补一条 continue prompt。
//
// 为什么必须在这里：pi 的会话文件只是历史，load 不会重新驱动被打断的
// turn；旧 adapter 已经随租约消失，codeg 那条 prompt 永远等不到响应。
// 注入走 TurnRetrier，响应 id 会改回原 prompt id，codeg 看到一次正常
// turn_end，而不是 aborted 后一直 in_progress（conv 1819）。
func (r *acpRunner) resumeInterruptedTurn(info migrationResume) {
	cause := "会话迁移：旧租约传输中断"
	if info.degraded {
		cause = "会话迁移：控制面无可用的会话文件，已用空会话恢复"
	}
	if r.turnRetry == nil || !r.turnRetry.ResumeInterruptedTurn(cause, r.lastPromptSnapshot()) {
		r.logf("MIGRATE-RESUME-SKIP trace=%s reason=no_prompt_id", r.cfg.trace)
		return
	}
	r.logf("MIGRATE-RESUME-INJECT trace=%s cause=%s degraded=%v", r.cfg.trace, info.reason, info.degraded)
	r.migrateEvent("resume", "", "", 0, "continue prompt injected: "+info.reason, false)
}

// awaitACPResult 等一条指定 id 的 JSON-RPC 响应；期间的通知/回放全部丢弃。
func awaitACPResult(tio sessionclient.TakeoverIO, id string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		if time.Now().After(deadline) {
			return fmt.Errorf("等待响应超时（id=%s）", id)
		}
		line, err := tio.ReadLine(time.Until(deadline))
		if err != nil {
			return err
		}
		var msg struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Error  *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal(line, &msg); err != nil {
			continue // adapter 可能打非 JSON 日志行
		}
		if msg.Method != "" || len(msg.ID) == 0 {
			continue
		}
		var got string
		if err := json.Unmarshal(msg.ID, &got); err != nil || got != id {
			continue
		}
		if msg.Error != nil {
			return fmt.Errorf("adapter 返回错误 %d: %s", msg.Error.Code, msg.Error.Message)
		}
		return nil
	}
}
