// Package preflight 在提交一次性任务或远端会话**之前**做统一选路与生命周期检查。
//
// 背景：shim 会话已经走 internal/sched（租约临期、排空、冷却、内存/负载），
// 但 `bridge exec -backend colab` 和 `acp-remote -backend colab` 过去只按名字
// 取配置里的后端，连一个健康探测都不做；relay 没有在线执行端时直接 503，
// 调用方看到的只有 “503 Service Unavailable”，既不知道是租约过期、正在排空，
// 还是执行端没挂上，也没有机会换后端。
//
// 本包把“能不能现在把活送上去”收敛成一次可解释的决策：
//
//	Plan.Ordered  按优先级排列的可用目标（第一个是首选）
//	Plan.Rejected 每个被拒后端的人类可读原因（运维最常问“为什么没去 Colab”）
//	Target.Reason 选中原因（含租约剩余时间）
//
// 它只做决策，不迁移/不杀进程，也不改变正在跑的会话。
package preflight

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/router"
	"github.com/stickland1101/bridge/internal/sched"
)

// Options 描述一次提交。
type Options struct {
	// Want 非空时只评估该后端（用户显式 -backend）。
	Want string
	// NeedSession 为 true 时按会话槽位/能力准入；否则按 exec 槽位。
	NeedSession bool
	// Agent 用于能力声明与内存估算（pi / claude）。
	Agent string
	// EstMB 是远端进程的预估常驻内存；0 表示不做内存准入。
	EstMB int64
	// RemoteOnly 排除本机后端（acp-remote / sync 必须远端）。
	RemoteOnly bool
	// AdapterPath 是远端 adapter 路径；非空时走 router 的 allowed-roots 检查。
	AdapterPath string
	// Routing 是分流策略（sched.json 的 routing 段）；nil 等价于零值
	//（priority、无 Order，行为与改动前完全一致）。
	Routing *sched.RoutingPolicy
	// Now 便于测试注入。
	Now time.Time
}

func (o Options) now() time.Time {
	if o.Now.IsZero() {
		return time.Now()
	}
	return o.Now
}

// Target 是一个可用目标。
type Target struct {
	Backend    client.Backend
	Health     client.Health
	Reason     string
	Lease      sched.ColabLease
	RemainingS int64 // <0 表示没有到期时间
}

// Plan 是一次预检结论。
type Plan struct {
	// Target 是首选目标；Backend.Name == "" 表示没有可用目标。
	Target Target
	// Ordered 是按优先级排列的全部可用目标（含 Target）。
	Ordered []Target
	// Rejected 是后端名 -> 拒绝原因。
	Rejected map[string]string
	// RejectedCode 与 Rejected 并存：后端名 -> waitReason 码（sched 枚举）。
	// 只有码能确定的拒绝才填：内存/负载合查（ResourceFits）拆不开，不填；
	// Colab 准入的码直接取 ColabAdmission.Code。
	RejectedCode map[string]string
	// Waited 是 Wait() 为等容量实际花的时间；TimedOut 表示等到超时仍没有目标。
	// 两者只在 Wait() 里设置，Choose() 保持零值。
	Waited   time.Duration
	TimedOut bool
}

// OK 报告是否有可用目标。
func (p Plan) OK() bool { return p.Target.Backend.Name != "" }

// RejectedText 把拒绝原因格式化成稳定、可排序的一行，供 CLI/日志使用。
func (p Plan) RejectedText() string {
	if len(p.Rejected) == 0 {
		return ""
	}
	names := make([]string, 0, len(p.Rejected))
	for name := range p.Rejected {
		names = append(names, name)
	}
	sort.Strings(names)
	parts := make([]string, 0, len(names))
	for _, name := range names {
		parts = append(parts, name+": "+p.Rejected[name])
	}
	return strings.Join(parts, "; ")
}

// RejectedTextWithCodes 在拒绝原因后追加 code=<waitReason>，供 -why 输出用；
// RejectedText 保持原样（失败文案不进 codeg，不改）。
func (p Plan) RejectedTextWithCodes() string {
	if len(p.Rejected) == 0 {
		return ""
	}
	names := make([]string, 0, len(p.Rejected))
	for name := range p.Rejected {
		names = append(names, name)
	}
	sort.Strings(names)
	parts := make([]string, 0, len(names))
	for _, name := range names {
		part := name + ": " + p.Rejected[name]
		if code := p.RejectedCode[name]; code != "" {
			part += " [code=" + code + "]"
		}
		parts = append(parts, part)
	}
	return strings.Join(parts, "; ")
}

// Want 非空时只评估该后端；返回 error 仅表示“配置里没有这个后端”，
// 后端存在但不可用时通过 Plan.Rejected 解释。
func Choose(ctx context.Context, rt *router.Router, mgr *sched.Manager, opts Options) (Plan, error) {
	plan := Plan{Rejected: map[string]string{}, RejectedCode: map[string]string{}}
	// reject 同时写自由文本与码；code 为空表示这个拒绝拆不出确定的码。
	reject := func(name, reason, code string) {
		plan.Rejected[name] = reason
		if code != "" {
			plan.RejectedCode[name] = code
		}
	}
	if rt == nil {
		return plan, errors.New("router 未初始化")
	}
	want := strings.TrimSpace(opts.Want)
	if want != "" {
		found := false
		for _, b := range rt.Config().Backends {
			if b.Name == want {
				found = true
				break
			}
		}
		if !found {
			return plan, fmt.Errorf("未找到后端 %q", want)
		}
	}

	// All 会并发探测全部后端，并把不健康/饱和的也带回来，便于给出原因。
	rows := rt.All(ctx)
	// 饱和/失败的快照可能来自 health_ttl 缓存（默认 30s）。排队/重试时如果
	// 直接信这份旧快照，会白等到 TTL 过期；命中这两种情况就清缓存再探一次。
	refresh := false
	for _, row := range rows {
		if !row.OK || rt.Saturated(row.Health, opts.NeedSession) {
			refresh = true
			break
		}
	}
	if refresh {
		for _, row := range rows {
			rt.Invalidate(row.Backend.Name)
		}
		rows = rt.All(ctx)
	}
	req := router.Request{NeedSession: opts.NeedSession, Agent: opts.Agent, EstMB: opts.EstMB,
		NeedRemote: opts.RemoteOnly, Routing: opts.Routing, AdapterPath: opts.AdapterPath}
	now := opts.now()

	for _, row := range rows {
		b, h := row.Backend, row.Health
		if want != "" && b.Name != want {
			continue
		}
		if reason, ok := capabilityReason(b, h, opts); !ok {
			reject(b.Name, reason, sched.WaitReasonAgentUnsupported)
			continue
		}
		if !row.OK {
			reason := strings.TrimSpace(h.ErrText)
			if reason == "" {
				reason = "health check failed"
			}
			reject(b.Name, reason, sched.WaitReasonBackendUnhealthy)
			continue
		}
		if rt.Saturated(h, opts.NeedSession) {
			reject(b.Name, fmt.Sprintf("saturated %s", slotText(h, opts.NeedSession)), sched.WaitReasonExecutionSlot)
			continue
		}
		if !rt.ResourceFits(h, req) {
			reject(b.Name, "insufficient memory/load for EstMB="+fmt.Sprint(opts.EstMB), "")
			continue
		}

		target := Target{Backend: b, Health: h, RemainingS: -1, Reason: "ready"}
		if isColab(b, h) {
			adm := colabAdmission(mgr, b, h, now, opts.NeedSession)
			target.Lease = adm.Lease
			target.RemainingS = adm.RemainingS
			if !adm.Admitted {
				reject(b.Name, adm.Reason, adm.Code)
				continue
			}
			if adm.Reason != "" {
				target.Reason = adm.Reason
			}
		}
		plan.Ordered = append(plan.Ordered, target)
	}

	// 排序与 router.CandidatesFor 保持一致，避免两处选端结果不同：
	// balance 模式按 BalanceMetric，priority+Order 时 Order 分层先于打分，
	// 无 Order 时 EstMB>0 才按余量/负载打分（EstMB==0 保持纯 priority 序，
	// 即 rt.All 的顺序）。
	if want == "" && len(plan.Ordered) > 1 {
		rp := sched.RoutingPolicy{Mode: sched.RoutingModePriority, BalanceMetric: sched.BalanceMetricScore}
		if opts.Routing != nil {
			rp = *opts.Routing
		}
		if rp.IsBalance() || len(rp.Order) > 0 || opts.EstMB > 0 {
			sort.SliceStable(plan.Ordered, func(i, j int) bool {
				ti := router.RoutingTier(rp.Order, plan.Ordered[i].Backend.Name)
				tj := router.RoutingTier(rp.Order, plan.Ordered[j].Backend.Name)
				if ti != tj {
					return ti < tj
				}
				if rp.IsBalance() {
					return rt.BalanceKey(plan.Ordered[i].Backend, plan.Ordered[i].Health, req) >
						rt.BalanceKey(plan.Ordered[j].Backend, plan.Ordered[j].Health, req)
				}
				if opts.EstMB > 0 {
					si := rt.ScoreFor(plan.Ordered[i].Backend, plan.Ordered[i].Health, req)
					sj := rt.ScoreFor(plan.Ordered[j].Backend, plan.Ordered[j].Health, req)
					return si > sj
				}
				return false
			})
		}
	}
	if len(plan.Ordered) > 0 {
		plan.Target = plan.Ordered[0]
	}
	return plan, nil
}

// PreflightOne 是 Choose(Want=name) 的便捷形式。
func PreflightOne(ctx context.Context, rt *router.Router, mgr *sched.Manager,
	name string, opts Options) (Plan, error) {
	opts.Want = name
	return Choose(ctx, rt, mgr, opts)
}

// Wait 在容量不足时轮询，直到出现可用目标、超时或 ctx 取消。
//
// 这是“轻量队列”：没有中心队列进程，每个提交者自己等；执行端的
// max_jobs/max_sessions 仍是最终闸门。它的价值是把“现在没容量”从
// 立即 503 变成可控等待，并把最后一次 rejected 原因带回给调用方。
//
// timeout<=0 等价于只评估一次；interval<=0 时用 1s。
func Wait(ctx context.Context, rt *router.Router, mgr *sched.Manager,
	opts Options, timeout, interval time.Duration) (Plan, error) {
	start := time.Now()
	if interval <= 0 {
		interval = time.Second
	}
	for {
		plan, err := Choose(ctx, rt, mgr, opts)
		if err != nil {
			return plan, err
		}
		plan.Waited = time.Since(start)
		if plan.OK() {
			return plan, nil
		}
		if timeout <= 0 || plan.Waited >= timeout {
			plan.TimedOut = timeout > 0
			return plan, nil
		}
		// 清掉健康缓存：槽位释放/租约续期后，下一轮必须是新快照。
		// 同时清失败冷却：Wait 是带超时的显式重试循环，每轮都是一次
		// 有意的重新探测，不应被通用失败冷却堵死（冷却只约束一次性决策）。
		for _, b := range rt.Config().Backends {
			rt.Invalidate(b.Name)
			rt.ResetFailures(b.Name)
		}
		d := interval
		if remaining := timeout - plan.Waited; d > remaining {
			d = remaining
		}
		select {
		case <-ctx.Done():
			plan.Waited = time.Since(start)
			return plan, ctx.Err()
		case <-time.After(d):
		}
	}
}

// capabilityReason 检查后端是否具备运行该请求的静态能力。
func capabilityReason(b client.Backend, h client.Health, opts Options) (string, bool) {
	if opts.RemoteOnly && b.Local {
		return "local backend (remote required)", false
	}
	if opts.NeedSession && !b.Session {
		return "session disabled on backend", false
	}
	if !opts.NeedSession && !b.Exec && !b.Local {
		return "exec disabled on backend", false
	}
	if !opts.NeedSession || strings.TrimSpace(opts.Agent) == "" {
		return "", true
	}
	cls := sched.Class(opts.Agent)
	switch cls {
	case "pi":
		return "", true
	case "claude":
		if containsFold(b.Agents, "claude") {
			return "", true
		}
		return "agent claude not declared in backend.agents", false
	default:
		if containsFold(b.Agents, cls) {
			return "", true
		}
		return "agent " + cls + " not declared in backend.agents", false
	}
}

func isColab(b client.Backend, h client.Health) bool {
	return strings.EqualFold(b.Kind, "colab") || strings.EqualFold(h.RuntimeKind, "colab")
}

func colabAdmission(mgr *sched.Manager, b client.Backend, h client.Health,
	now time.Time, needSession bool) sched.ColabAdmission {
	c := sched.Candidate{
		Name:           b.Name,
		Healthy:        true,
		Saturated:      h.MaxSessions > 0 && h.Sessions >= int64(h.MaxSessions),
		Priority:       b.Priority,
		CanSession:     b.Session,
		MemTotalMB:     h.MemTotalMB,
		MemAvailMB:     h.MemAvailMB,
		MemWorkingMB:   h.MemWorkingMB,
		MemHighMB:      h.MemHighMB,
		MemMaxMB:       h.MemMaxMB,
		Load1:          h.Load1,
		CPU:            h.CPU,
		Sessions:       h.Sessions,
		MaxSessions:    h.MaxSessions,
		PressureFull10: h.PressureFull10,
		Kind:           b.Kind,
		RuntimeKind:    h.RuntimeKind,
		RuntimeID:      h.RuntimeID,
		LeaseStatus:    h.LeaseStatus,
		LeaseExpiresAt: h.LeaseExpiresAt,
		Accelerator:    h.Accelerator,
	}
	if mgr == nil {
		return sched.ColabAdmission{Admitted: true, RemainingS: -1, Reason: "colab ready", Code: sched.WaitReasonOK}
	}
	if needSession {
		return mgr.ColabAdmission(c, now)
	}
	return mgr.ColabExecAdmission(c, now)
}

func slotText(h client.Health, needSession bool) string {
	if needSession && h.MaxSessions > 0 {
		return fmt.Sprintf("%d/%d sessions", h.Sessions, h.MaxSessions)
	}
	return fmt.Sprintf("%d/%d jobs", h.Active, h.MaxJobs)
}

func containsFold(list []string, want string) bool {
	for _, v := range list {
		if strings.EqualFold(strings.TrimSpace(v), want) {
			return true
		}
	}
	return false
}

// Retryable 判断一个提交错误是否值得换后端重试。
//
// 只应对“连接尚未建立/请求被立即拒绝”的错误重试；调用方还必须确认
// 远端没有产生任何输出，否则重跑会重复副作用。
func Retryable(err error) bool {
	if err == nil {
		return false
	}
	s := strings.ToLower(err.Error())
	// 只重试“请求没有被执行端接住”的错误。超时/EOF 可能发生在进程已经
	// 启动之后，重跑会重复副作用；这类交给调用方报错。
	for _, frag := range []string{
		"503", "service unavailable", "no available backend",
		"connection refused", "no route to host", "dial tcp",
		"server busy", "empty backend",
	} {
		if strings.Contains(s, frag) {
			return true
		}
	}
	return false
}

// NewTraceID 生成短 trace id，写进 CLI 日志与错误信息，便于把控制面
// 的一次提交和远端/面板日志对上。没有可用的随机源时退回时间戳。
func NewTraceID() string {
	var b [4]byte
	if _, err := rand.Read(b[:]); err == nil {
		return hex.EncodeToString(b[:])
	}
	return fmt.Sprintf("%08x", time.Now().UnixNano()&0xffffffff)
}
