package sched

import (
	"os"
	"path/filepath"
	"strings"
	"time"
)

// CheckoutProbe 是对目标工作区结账（checkout）的一次只读探测结果。
//
// 2026-12-16 P0：workspace_sync 只推会话 HOME（/tmp），/work 下的仓库目录
// 从未被推过，放置时也不校验目标目录是不是一个可用 checkout，导致 11 个
// lane 共 23 次 blocked。这里把“目录在、是 git 仓库、HEAD 有效、有 origin、
// origin 可达”收敛成一个可判定的快照：任一项不满足都不能把会话绑上去。
type CheckoutProbe struct {
	Exists bool
	GitDir bool
	// HeadOK 表示 `git rev-parse --verify HEAD` 成功：空仓库（只有
	// .git 没有任何提交）或损坏仓库都是 false。
	HeadOK bool
	// Origin 是 remote.origin.url 的本地配置值；空表示没配远端。
	Origin string
	// OriginReachable 表示一次短超时的 `git ls-remote --heads origin`
	// 成功。网络/凭据问题都按不可达处理（保守：宁可换租约，不静默落空仓）。
	OriginReachable bool
	// HasEntries 表示目录里至少有一个条目（含隐藏文件）。缺 .git 时用它
	// 区分“真正空的工作区”和“有内容但不是 git checkout”：前者降级放行，
	// 后者才是已证实损坏、可以隔离。
	HasEntries bool
	// Detail 是探测过程中的诊断信息（脚本错误、git 输出等），只用于日志。
	Detail string
}

// Ready 报告该 checkout 是否可以直接承接会话。
func (p CheckoutProbe) Ready() bool {
	return p.Exists && p.GitDir && p.HeadOK &&
		strings.TrimSpace(p.Origin) != "" && p.OriginReachable
}

// NotReadyReason 返回第一条不满足项的中文原因（Ready 时为 ""）。
func (p CheckoutProbe) NotReadyReason() string {
	switch {
	case !p.Exists:
		return "工作区目录不存在"
	case !p.GitDir:
		return "缺 .git（不是 git checkout）"
	case !p.HeadOK:
		return "HEAD 无效（空仓库或损坏）"
	case strings.TrimSpace(p.Origin) == "":
		return "缺 remote.origin"
	case !p.OriginReachable:
		return "origin 不可达"
	}
	return ""
}

// EmptyWorkspace 报告目标是否是一个存在的空目录（没有任何条目，也没有
// .git/HEAD/origin）。空工作区缺 .git 不是损坏：不能因此隔离健康租约。
func (p CheckoutProbe) EmptyWorkspace() bool {
	return p.Exists && !p.GitDir && !p.HasEntries &&
		!p.HeadOK && strings.TrimSpace(p.Origin) == ""
}

// ConfirmedDamageReason 只返回“已证实损坏”的原因；空工作区或缺 .git 但
// 没有条目证据的情况返回 ""，调用方应降级放行而不是隔离。
func (p CheckoutProbe) ConfirmedDamageReason() string {
	if p.Ready() || p.EmptyWorkspace() {
		return ""
	}
	if p.Exists && !p.GitDir && !p.HasEntries {
		// 没有条目证据时无法证实损坏：按空工作区处理，宁可放行不隔离。
		return ""
	}
	return p.NotReadyReason()
}

// UnsafeWorkspaceRoot 与 acp-remote 的 WORKSPACE-SYNC-SKIP/unsafe-root 判据
// 完全一致：这些系统目录（以及 HOME 根）不是可同步工作区。
func UnsafeWorkspaceRoot(p string) bool {
	clean := filepath.Clean(strings.TrimSpace(p))
	if clean == "" || clean == "." {
		return false
	}
	switch clean {
	case "/", "/tmp", "/var/tmp", "/home", "/root", "/usr", "/etc", "/var":
		return true
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" && clean == filepath.Clean(home) {
		return true
	}
	return false
}

// ValidCheckoutQuarantinePath 判断隔离标记记录的路径能否作为隔离依据。
// 旧版本曾把 /tmp 等 unsafe-root 写成隔离：这类标记必须丢弃自愈，不能
// 继续拦截健康租约。
func ValidCheckoutQuarantinePath(p string) bool {
	p = strings.TrimSpace(p)
	if p == "" || !filepath.IsAbs(p) {
		return false
	}
	clean := filepath.Clean(p)
	if clean == "." || clean == "/" {
		return false
	}
	return !UnsafeWorkspaceRoot(clean)
}

// CheckoutAction 是放置前对一条租约 checkout 的处置决定。
type CheckoutAction int

const (
	// CheckoutAllow：checkout 就绪，可以绑定。
	CheckoutAllow CheckoutAction = iota
	// CheckoutRepair：未就绪，但还没重跑过 workspace_sync；先修复一次。
	CheckoutRepair
	// CheckoutQuarantine：修复后仍未就绪，隔离该租约（不绑定）。
	CheckoutQuarantine
)

func (a CheckoutAction) String() string {
	switch a {
	case CheckoutAllow:
		return "allow"
	case CheckoutRepair:
		return "repair"
	case CheckoutQuarantine:
		return "quarantine"
	default:
		return "unknown"
	}
}

// DecideCheckoutRepair 是就绪门的纯决策：就绪直接放行；未就绪时只给一次
// 修复机会（重跑 workspace_sync），修复后仍坏才隔离。repairTried 由调用方
// 在真正重推之后置 true 再判一次。
func DecideCheckoutRepair(p CheckoutProbe, repairTried bool) CheckoutAction {
	if p.Ready() || p.EmptyWorkspace() {
		return CheckoutAllow
	}
	if p.ConfirmedDamageReason() == "" {
		// 不能证实损坏的探测结果不进入隔离，降级放行并交由调用方留日志。
		return CheckoutAllow
	}
	if !repairTried {
		return CheckoutRepair
	}
	return CheckoutQuarantine
}

// DefaultCheckoutQuarantineTTL 是 checkout 隔离的默认 TTL：到期后不再永久
// 拦截，而是在下一次放置前做一次只读复探。证据（2026-12-18）：隔离没有
// TTL 时，origin 恢复后租约仍被 stale health 永久挡住。
const DefaultCheckoutQuarantineTTL = 15 * time.Minute

func checkoutQuarantineUntil(h ColabHealth) int64 {
	if h.CheckoutUntil > 0 {
		return h.CheckoutUntil
	}
	// 兼容旧版本写下的记录（只有 since/updated_at，没有 until）：按首次
	// 隔离时间 + TTL 推导，保证已存在的 stale quarantine 也能到期复探。
	base := h.CheckoutSince
	if base <= 0 {
		base = h.UpdatedAt
	}
	if base <= 0 {
		return 0
	}
	return base + int64(DefaultCheckoutQuarantineTTL/time.Second)
}

// CheckoutQuarantineExpired 报告隔离标记是否已到 TTL 复探时间。只读判断，
// 不修改任何状态；未隔离/缺少时间锚点（无法判断年龄）时返回 false，保守
// 维持隔离而不是静默放行。
func CheckoutQuarantineExpired(h ColabHealth, now time.Time) bool {
	if !h.CheckoutQuarantined {
		return false
	}
	until := checkoutQuarantineUntil(h)
	return until > 0 && now.Unix() >= until
}

// mergeCheckoutQuarantine 把真实租约名下的隔离字段合并到候选名的健康账本上。
// 只合并隔离字段：冷却/连续失败计数仍以候选名为准，不能让另一个名字的
// 冷却拖累候选，也不能让候选的冷却被隔离覆盖。
func mergeCheckoutQuarantine(dst *ColabHealth, src ColabHealth) {
	if dst == nil || !src.CheckoutQuarantined || dst.CheckoutQuarantined {
		return
	}
	if !ValidCheckoutQuarantinePath(src.CheckoutPath) {
		return
	}
	dst.CheckoutQuarantined = true
	dst.CheckoutPath = src.CheckoutPath
	dst.CheckoutReason = src.CheckoutReason
	dst.CheckoutSince = src.CheckoutSince
	dst.CheckoutUntil = src.CheckoutUntil
	dst.CheckoutCheckedAt = src.CheckoutCheckedAt
}

// QuarantineCheckout 把一条租约标记为“checkout 未就绪”，写进
// colab-health.json。隔离带 TTL（CheckoutUntil = now + DefaultCheckoutQuarantineTTL），
// 到期后由放置前的只读复探决定清除或续期；不会因为一次普通成功而消失。
func (s *ColabRuntimeState) QuarantineCheckout(backend, path, reason string, now time.Time) error {
	if s == nil || backend == "" || s.HealthPath == "" {
		return nil
	}
	path = strings.TrimSpace(path)
	if !ValidCheckoutQuarantinePath(path) {
		return nil
	}
	err := updateJSON(s.HealthPath, &colabHealthFile{Version: 1, Backends: map[string]ColabHealth{}},
		func(v any) error {
			f := v.(*colabHealthFile)
			if f.Backends == nil {
				f.Backends = map[string]ColabHealth{}
			}
			sanitizeColabHealthBackends(f.Backends)
			h := f.Backends[backend]
			h.CheckoutQuarantined = true
			h.CheckoutPath = path
			h.CheckoutReason = strings.TrimSpace(reason)
			if len(h.CheckoutReason) > 300 {
				h.CheckoutReason = h.CheckoutReason[:300]
			}
			if h.CheckoutSince == 0 {
				h.CheckoutSince = now.Unix()
			}
			h.CheckoutUntil = now.Add(DefaultCheckoutQuarantineTTL).Unix()
			h.UpdatedAt = now.Unix()
			f.Backends[backend] = h
			return nil
		})
	if err == nil {
		s.Reload()
	}
	return err
}

// RenewCheckoutQuarantine 在 TTL 到期后的只读复探仍不可达时续期：
// 滚动 CheckoutUntil/CheckedAt/UpdatedAt，保留 CheckoutReason/CheckoutPath/
// CheckoutSince，且绝不触碰 CooldownUntil/ConsecutiveFailures/LastError。
func (s *ColabRuntimeState) RenewCheckoutQuarantine(backend string, now time.Time) error {
	if s == nil || backend == "" || s.HealthPath == "" {
		return nil
	}
	err := updateJSON(s.HealthPath, &colabHealthFile{Version: 1, Backends: map[string]ColabHealth{}},
		func(v any) error {
			f := v.(*colabHealthFile)
			sanitized := sanitizeColabHealthBackends(f.Backends)
			h, ok := f.Backends[backend]
			if !ok || !h.CheckoutQuarantined || !ValidCheckoutQuarantinePath(h.CheckoutPath) {
				if sanitized {
					return nil
				}
				return errNoWrite
			}
			// 保留原 reason/path/since，只延长 TTL 并记录复探证据时间。
			h.CheckoutUntil = now.Add(DefaultCheckoutQuarantineTTL).Unix()
			h.CheckoutCheckedAt = now.Unix()
			h.UpdatedAt = now.Unix()
			f.Backends[backend] = h
			return nil
		})
	if err == nil {
		s.Reload()
	}
	return err
}

// ClearCheckoutQuarantine 清除隔离标记。只应在一次就绪探测之后调用：
// 隔离不会因为一次无关的成功而自动消失（到期后也必须先经过只读复探）。
func (s *ColabRuntimeState) ClearCheckoutQuarantine(backend string) error {
	if s == nil || backend == "" || s.HealthPath == "" {
		return nil
	}
	err := updateJSON(s.HealthPath, &colabHealthFile{Version: 1, Backends: map[string]ColabHealth{}},
		func(v any) error {
			f := v.(*colabHealthFile)
			sanitized := sanitizeColabHealthBackends(f.Backends)
			h, ok := f.Backends[backend]
			if !ok || !h.CheckoutQuarantined {
				if sanitized {
					return nil
				}
				return errNoWrite
			}
			h.CheckoutQuarantined = false
			h.CheckoutPath = ""
			h.CheckoutReason = ""
			h.CheckoutSince = 0
			h.CheckoutUntil = 0
			h.CheckoutCheckedAt = 0
			if h.ConsecutiveFailures == 0 && h.CooldownUntil == 0 &&
				h.LastError == "" && h.UpdatedAt == 0 {
				delete(f.Backends, backend)
			} else {
				f.Backends[backend] = h
			}
			return nil
		})
	if err == nil {
		s.Reload()
	}
	return err
}
