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
	// 成功且至少返回一个 ref。网络/凭据/403/404/空载都按不可达处理
	// （保守：宁可换租约，不静默落空仓）。
	OriginReachable bool
	// OriginFailureKind 是 origin 探测失败分型（DNS/HTTP 403/404/缺
	// insteadOf/空载等）；Detail 保留脱敏后的 git 失败原文。
	OriginFailureKind string
	// HasEntries 表示目录里至少有一个条目（含隐藏文件）。缺 .git 时用它
	// 区分“真正空的工作区”和“有内容但不是 git checkout”：前者降级放行，
	// 后者才是已证实损坏、可以隔离。
	HasEntries bool
	// HasPhysicalEntries 表示目录里至少有一个物理条目（含 HasEntries
	// 忽略的 .pi/manifest 元数据）。与 HasEntries 合看可区分“物理空
	// 目录”（可 repair clone）与“仅元数据目录”（物理非空，clone
	// 脚本会拒绝，本轮保留 allow_empty 现状、不进 repair）。
	HasPhysicalEntries bool
	// Symlink 表示目标本身是符号链接：拒绝跟随（clone repair 同样拒绝），
	// 不能把链接指向的空目录当空工作区放行。
	Symlink bool
	// Detail 是探测过程中的诊断信息（脚本错误、git 输出等），只用于日志。
	Detail string
	// ProbeIndeterminate 表示探测本身未能完成（Exec 失败/脚本异常退出）。
	// 这不是已证实的 checkout 损坏，必须按 UNKNOWN 放行/交给真实 clone 门，
	// 不能当作目录不存在去隔离或打开确定性熔断。
	ProbeIndeterminate bool
}

// Ready 报告该 checkout 是否可以直接承接会话。
func (p CheckoutProbe) Ready() bool {
	return p.Exists && p.GitDir && p.HeadOK &&
		strings.TrimSpace(p.Origin) != "" && p.OriginReachable
}

// NotReadyReason 返回第一条不满足项的中文原因（Ready 时为 ""）。
func (p CheckoutProbe) NotReadyReason() string {
	if p.ProbeIndeterminate {
		if detail := strings.TrimSpace(p.Detail); detail != "" {
			return detail
		}
		return "探测未能完成"
	}
	switch {
	case p.Symlink:
		return "工作区是符号链接（拒绝跟随，缺 .git checkout）"
	case !p.Exists:
		return "工作区目录不存在"
	case !p.GitDir:
		return "缺 .git（不是 git checkout）"
	case !p.HeadOK:
		return "HEAD 无效（空仓库或损坏）"
	case strings.TrimSpace(p.Origin) == "":
		return "缺 remote.origin"
	case !p.OriginReachable:
		reason := "origin 不可达"
		if label := OriginFailureLabel(p.OriginFailureKind); label != "" {
			reason += "（" + label + "）"
		}
		if detail := strings.TrimSpace(p.Detail); detail != "" {
			reason += ": " + detail
		}
		return reason
	}
	return ""
}

// EmptyWorkspace 报告目标是否是一个存在的空目录（没有任何条目，也没有
// .git/HEAD/origin）。空工作区缺 .git 不是损坏：不能因此隔离健康租约。
// OriginIndeterminate reports an origin probe result that is UNKNOWN rather
// than confirmed damage (pre-capability probe lacked credentials / got 403).
func (p CheckoutProbe) OriginIndeterminate() bool {
	return !p.Ready() && (p.ProbeIndeterminate || OriginFailureIndeterminate(p.OriginFailureKind))
}

func (p CheckoutProbe) EmptyWorkspace() bool {
	return p.Exists && !p.Symlink && !p.GitDir && !p.HasEntries &&
		!p.HeadOK && strings.TrimSpace(p.Origin) == ""
}

// PhysicalEmptyWorkspace is an existing, physically empty non-git directory
// (no entries at all, metadata included): a missing checkout that clone
// repair can land into. Metadata-only dirs (HasPhysicalEntries) are not
// physical-empty and keep the allow_empty status quo.
func (p CheckoutProbe) PhysicalEmptyWorkspace() bool {
	return p.EmptyWorkspace() && !p.HasPhysicalEntries
}

// ConfirmedDamageReason 只返回“已证实损坏”的原因；空工作区或缺 .git 但
// 没有条目证据的情况返回 ""，调用方应降级放行而不是隔离。
func (p CheckoutProbe) ConfirmedDamageReason() string {
	if p.Ready() || p.EmptyWorkspace() {
		return ""
	}
	if p.Symlink {
		return p.NotReadyReason()
	}
	if p.Exists && !p.GitDir && !p.HasEntries {
		// 没有条目证据时无法证实损坏：按空工作区处理，宁可放行不隔离。
		return ""
	}
	if p.OriginIndeterminate() {
		// 预探测无 lane capability/缺凭据/403 repo-not-allowed 属 UNKNOWN，
		// 不能证实 checkout 损坏：放行派发，由真实 capability clone 兜底。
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
// 拦截，而是在下一次放置前先 repair 再复探（2026-12-25 起；此前只读复探
// 永不 repair，可修 checkout 到期也自愈不了）。证据（2026-12-18）：隔离
// 没有 TTL 时，origin 恢复后租约仍被 stale health 永久挡住。
// 注：双 TTL 常量并存——本常量 15m 是 legacy/续期退避基准，
// CheckoutQuarantineTTL 30m 是 instance+repo 首次隔离 TTL；续期退避统一
// 以本常量为基准倍增（见 checkoutQuarantineRenewBackoff），不混用 30m。
const DefaultCheckoutQuarantineTTL = 15 * time.Minute

// checkoutQuarantineRenewBackoff 是到期 repair/复探仍失败后的续隔离退避：
// attempts=1→15m、2→30m、3→60m、≥4→120m 封顶。退避保证失败后下次到期
// 后移，不在每次放置时无限重复 repair/只读复探。
func checkoutQuarantineRenewBackoff(attempts int) time.Duration {
	if attempts < 1 {
		attempts = 1
	}
	shift := attempts - 1
	if shift > 3 {
		shift = 3
	}
	return DefaultCheckoutQuarantineTTL << shift
}

func checkoutQuarantineUntil(h ColabHealth) int64 {
	if h.CheckoutUntil > 0 {
		return h.CheckoutUntil
	}
	if h.CheckoutExpiresAt > 0 {
		return h.CheckoutExpiresAt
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

func checkoutQuarantineRecordExpired(rec CheckoutQuarantineRecord, now time.Time) bool {
	until := rec.ExpiresAt
	if until <= 0 {
		if rec.Since <= 0 {
			return false
		}
		until = rec.Since + int64(DefaultCheckoutQuarantineTTL/time.Second)
	}
	return until > 0 && now.Unix() >= until
}

// CheckoutQuarantineExpiredFor reports whether an expired quarantine exists
// for the given (instance, repo). It lets the placement gate repair+reprobe
// after TTL without treating unexpired markers as absent.
func CheckoutQuarantineExpiredFor(h ColabHealth, instanceID, repo string, now time.Time) bool {
	instanceID = strings.TrimSpace(instanceID)
	repo = normalizeRepoPath(repo)
	for _, rec := range healthQuarantineRecords(h) {
		if !ValidCheckoutQuarantinePath(rec.Repo) {
			continue
		}
		if !HealthMatchesInstance(rec.InstanceID, instanceID) {
			continue
		}
		if repo != "" && normalizeRepoPath(rec.Repo) != repo {
			continue
		}
		if checkoutQuarantineRecordExpired(rec, now) {
			return true
		}
	}
	return false
}

// normalizeRepoPath compares repo/workspace paths by cleaned absolute spelling.
func normalizeRepoPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	return filepath.Clean(p)
}

// healthQuarantineRecords returns the scoped records plus a synthesized
// top-level record (for legacy files / in-memory fixtures).
func healthQuarantineRecords(h ColabHealth) []CheckoutQuarantineRecord {
	records := append([]CheckoutQuarantineRecord(nil), h.CheckoutQuarantines...)
	if h.CheckoutQuarantined {
		top := recordFromTopLevel(h)
		if !ValidCheckoutQuarantinePath(top.Repo) {
			top.Repo = strings.TrimSpace(h.CheckoutPath)
		}
		dup := false
		for _, rec := range records {
			if normalizeRepoPath(rec.Repo) == normalizeRepoPath(top.Repo) &&
				strings.TrimSpace(rec.InstanceID) == strings.TrimSpace(top.InstanceID) &&
				(rec.Since == top.Since || rec.Since == 0 || top.Since == 0) {
				dup = true
				break
			}
		}
		if !dup {
			records = append(records, top)
		}
	}
	return records
}

// mergeCheckoutQuarantine 把真实租约名下的隔离字段合并到候选名的健康账本上。
// 只合并隔离字段：冷却/连续失败计数仍以候选名为准，不能让另一个名字的
// 冷却拖累候选，也不能让候选的冷却被隔离覆盖。
func mergeCheckoutQuarantine(dst *ColabHealth, src ColabHealth) {
	if dst == nil {
		return
	}
	records := healthQuarantineRecords(src)
	for _, rec := range records {
		if !ValidCheckoutQuarantinePath(rec.Repo) {
			continue
		}
		dup := false
		for _, existing := range dst.CheckoutQuarantines {
			if normalizeRepoPath(existing.Repo) == normalizeRepoPath(rec.Repo) &&
				strings.TrimSpace(existing.InstanceID) == strings.TrimSpace(rec.InstanceID) &&
				existing.Since == rec.Since {
				dup = true
				break
			}
		}
		if !dup {
			dst.CheckoutQuarantines = append(dst.CheckoutQuarantines, rec)
		}
		if !dst.CheckoutQuarantined {
			mirrorCheckoutQuarantine(dst, rec)
		}
	}
}

// ActiveCheckoutQuarantine returns an active quarantine record relevant to
// (instanceID, repo). Identity-less legacy callers may be blocked by UNKNOWN
// records; concrete instances only match their own instance and repo. A
// concrete instance with unknown repo (admission/preflight) is never blocked
// backend-wide; the placement gate enforces the repo-scoped record.
func ActiveCheckoutQuarantine(h ColabHealth, instanceID, repo string, now time.Time) (CheckoutQuarantineRecord, bool) {
	instanceID = strings.TrimSpace(instanceID)
	repo = normalizeRepoPath(repo)
	if instanceID != "" && repo == "" {
		return CheckoutQuarantineRecord{}, false
	}
	for _, rec := range healthQuarantineRecords(h) {
		if !ValidCheckoutQuarantinePath(rec.Repo) {
			continue
		}
		if !HealthMatchesInstance(rec.InstanceID, instanceID) {
			continue
		}
		if checkoutQuarantineRecordExpired(rec, now) {
			// TTL elapsed: placement gate re-probes/self-heals.
			continue
		}
		if OriginFailureReasonIndeterminate(rec.Reason) {
			// Legacy UNKNOWN probe record (missing capability/credentials or
			// 403 repo-not-allowed) must not block dispatch; the placement
			// gate re-probes and allows/refreshes it.
			continue
		}
		if repo != "" && normalizeRepoPath(rec.Repo) != repo {
			continue
		}
		return rec, true
	}
	return CheckoutQuarantineRecord{}, false
}

func checkoutQuarantineReason(label string, rec CheckoutQuarantineRecord) string {
	reason := label + " checkout not ready"
	if rec.Repo != "" {
		reason += ": " + rec.Repo
	}
	if rec.Reason != "" {
		reason += "（" + rec.Reason + "）"
	}
	return reason
}

// QuarantineCheckout 是兼容旧调用方的入口：没有实例身份（wildcard），
// 使用默认 15m TTL，按 repo 独立记录，不再覆盖其他 repo。
func (s *ColabRuntimeState) QuarantineCheckout(backend, path, reason string, now time.Time) error {
	return s.quarantineCheckout(backend, "", path, reason, now, DefaultCheckoutQuarantineTTL)
}

// QuarantineCheckoutFor records an instance+repo-scoped quarantine with TTL.
// Other repos and other instances remain admissible.
func (s *ColabRuntimeState) QuarantineCheckoutFor(backend, instanceID, path, reason string, now time.Time) error {
	return s.quarantineCheckout(backend, strings.TrimSpace(instanceID), path, reason, now, CheckoutQuarantineTTL)
}

func (s *ColabRuntimeState) quarantineCheckout(backend, instanceID, path, reason string, now time.Time, ttl time.Duration) error {
	if s == nil || backend == "" || s.HealthPath == "" {
		return nil
	}
	path = strings.TrimSpace(path)
	if !ValidCheckoutQuarantinePath(path) {
		return nil
	}
	reason = strings.TrimSpace(reason)
	if len(reason) > 300 {
		reason = reason[:300]
	}
	expiresAt := int64(0)
	if ttl > 0 {
		expiresAt = now.Add(ttl).Unix()
	}
	err := updateJSON(s.HealthPath, &colabHealthFile{Version: 1, Backends: map[string]ColabHealth{}},
		func(v any) error {
			f := v.(*colabHealthFile)
			if f.Backends == nil {
				f.Backends = map[string]ColabHealth{}
			}
			sanitizeColabHealthBackends(f.Backends)
			h := f.Backends[backend]
			records := healthQuarantineRecords(h)
			rec := CheckoutQuarantineRecord{
				Repo:       path,
				Reason:     reason,
				Since:      now.Unix(),
				InstanceID: instanceID,
				ExpiresAt:  expiresAt,
			}
			kept := make([]CheckoutQuarantineRecord, 0, len(records)+1)
			replaced := false
			for _, old := range records {
				if normalizeRepoPath(old.Repo) == normalizeRepoPath(path) &&
					strings.TrimSpace(old.InstanceID) == strings.TrimSpace(instanceID) {
					// 重新隔离同一 (instance, repo) 不得把到期 repair 的
					// attempts 退避清零，否则退避可被反复重写绕过。
					rec.Attempts = old.Attempts
					kept = append(kept, rec)
					replaced = true
					continue
				}
				kept = append(kept, old)
			}
			if !replaced {
				kept = append(kept, rec)
			}
			h.CheckoutQuarantines = kept
			mirrorCheckoutQuarantine(&h, rec)
			h.CheckoutCheckedAt = 0
			h.UpdatedAt = now.Unix()
			f.Backends[backend] = h
			return nil
		})
	if err == nil {
		s.Reload()
	}
	return err
}

// RenewCheckoutQuarantine 在 TTL 到期 repair/复探仍失败时续期（无新证据
// 的兼容入口）：attempts 递增并按退避滚动 CheckoutUntil/CheckedAt/
// UpdatedAt，保留 CheckoutReason/CheckoutPath/CheckoutSince，且绝不触碰
// CooldownUntil/ConsecutiveFailures/LastError。
func (s *ColabRuntimeState) RenewCheckoutQuarantine(backend string, now time.Time) error {
	return s.renewCheckoutQuarantine(backend, "", "", "", now)
}

// RenewCheckoutQuarantineFor renews only the matching (instance, repo)
// quarantine record, preserving unrelated repos/instances on the backend.
func (s *ColabRuntimeState) RenewCheckoutQuarantineFor(backend, instanceID, path string, now time.Time) error {
	return s.renewCheckoutQuarantine(backend, strings.TrimSpace(instanceID), path, "", now)
}

// RenewCheckoutQuarantineWithEvidenceFor is the expired-TTL repair-failure
// renew: the matching (instance, repo) record keeps its Since, gets the new
// probe/repair evidence as Reason, Attempts+1, CheckedAt=now and a backed-off
// ExpiresAt (15m→30m→60m→120m cap), so the next placement inside the window
// is blocked without repeating repair/probe. Cooldown is never touched.
func (s *ColabRuntimeState) RenewCheckoutQuarantineWithEvidenceFor(backend, instanceID, path, reason string, now time.Time) error {
	return s.renewCheckoutQuarantine(backend, strings.TrimSpace(instanceID), path, reason, now)
}

func (s *ColabRuntimeState) renewCheckoutQuarantine(backend, instanceID, path, reason string, now time.Time) error {
	if s == nil || backend == "" || s.HealthPath == "" {
		return nil
	}
	repo := normalizeRepoPath(path)
	reason = strings.TrimSpace(reason)
	if len(reason) > 300 {
		reason = reason[:300]
	}
	err := updateJSON(s.HealthPath, &colabHealthFile{Version: 1, Backends: map[string]ColabHealth{}},
		func(v any) error {
			f := v.(*colabHealthFile)
			if f.Backends == nil {
				return errNoWrite
			}
			sanitized := sanitizeColabHealthBackends(f.Backends)
			h, ok := f.Backends[backend]
			if !ok {
				if sanitized {
					return nil
				}
				return errNoWrite
			}
			records := healthQuarantineRecords(h)
			kept := make([]CheckoutQuarantineRecord, 0, len(records))
			matched := false
			for _, rec := range records {
				if !ValidCheckoutQuarantinePath(rec.Repo) {
					kept = append(kept, rec)
					continue
				}
				match := true
				if repo != "" {
					if normalizeRepoPath(rec.Repo) != repo {
						match = false
					}
					if path != "" && !HealthMatchesInstance(rec.InstanceID, instanceID) {
						match = false
					}
				}
				if match {
					rec.Attempts++
					rec.CheckedAt = now.Unix()
					if reason != "" {
						rec.Reason = reason
					}
					rec.ExpiresAt = now.Add(checkoutQuarantineRenewBackoff(rec.Attempts)).Unix()
					matched = true
				}
				kept = append(kept, rec)
			}
			topPath := strings.TrimSpace(h.CheckoutPath)
			if topPath == "" {
				topPath = strings.TrimSpace(h.CheckoutRepo)
			}
			topValid := h.CheckoutQuarantined && ValidCheckoutQuarantinePath(topPath)
			topMatch := topValid && (repo == "" || normalizeRepoPath(topPath) == repo) &&
				(path == "" || HealthMatchesInstance(h.CheckoutInstanceID, instanceID) || strings.TrimSpace(h.CheckoutInstanceID) == "")
			if !matched && !topMatch {
				if sanitized {
					return nil
				}
				return errNoWrite
			}
			if matched {
				h.CheckoutQuarantines = kept
			}
			if topMatch || path == "" {
				// top-level 镜像同步被续期记录的 attempts/退避/新证据；
				// since/path 保留。同 repo 但不同 instance 的 top-level
				// 镜像属于另一实例，不能借本次复探被连带续期（topMatch
				// 已按 instance 过滤；path=="" 的旧入口续全部记录，
				// 镜像取同 repo 的那条）。
				until := now.Add(DefaultCheckoutQuarantineTTL).Unix()
				for _, rec := range kept {
					if normalizeRepoPath(rec.Repo) != normalizeRepoPath(topPath) {
						continue
					}
					if path != "" && !HealthMatchesInstance(rec.InstanceID, instanceID) {
						continue
					}
					until = rec.ExpiresAt
					h.CheckoutAttempts = rec.Attempts
					if reason != "" {
						h.CheckoutReason = rec.Reason
					}
					break
				}
				h.CheckoutUntil = until
				h.CheckoutExpiresAt = until
				h.CheckoutCheckedAt = now.Unix()
			}
			h.UpdatedAt = now.Unix()
			f.Backends[backend] = h
			return nil
		})
	if err == nil {
		s.Reload()
	}
	return err
}

// ClearCheckoutQuarantine 清除该后端全部隔离标记（兼容旧入口）。
func (s *ColabRuntimeState) ClearCheckoutQuarantine(backend string) error {
	return s.clearCheckoutQuarantine(backend, "", "")
}

// ClearCheckoutQuarantineFor clears only the given repo's quarantine record
// (and any legacy record for that repo), preserving quarantines for other
// repos on the same backend/instance.
func (s *ColabRuntimeState) ClearCheckoutQuarantineFor(backend, instanceID, path string) error {
	return s.clearCheckoutQuarantine(backend, instanceID, path)
}

func (s *ColabRuntimeState) clearCheckoutQuarantine(backend, instanceID, path string) error {
	if s == nil || backend == "" || s.HealthPath == "" {
		return nil
	}
	repo := normalizeRepoPath(path)
	err := updateJSON(s.HealthPath, &colabHealthFile{Version: 1, Backends: map[string]ColabHealth{}},
		func(v any) error {
			f := v.(*colabHealthFile)
			if f.Backends == nil {
				return errNoWrite
			}
			sanitized := sanitizeColabHealthBackends(f.Backends)
			h, ok := f.Backends[backend]
			if !ok {
				if sanitized {
					return nil
				}
				return errNoWrite
			}
			records := healthQuarantineRecords(h)
			kept := make([]CheckoutQuarantineRecord, 0, len(records))
			removed := false
			for _, rec := range records {
				if repo != "" && normalizeRepoPath(rec.Repo) != repo {
					kept = append(kept, rec)
					continue
				}
				// repo == "" clears all; matching repo clears any instance
				// record for that repo (including legacy/old-instance records).
				_ = instanceID
				removed = true
			}
			if !removed {
				if sanitized {
					return nil
				}
				return errNoWrite
			}
			if len(kept) > 0 {
				h.CheckoutQuarantines = kept
				mirrorCheckoutQuarantine(&h, kept[len(kept)-1])
			} else {
				h.CheckoutQuarantines = nil
				clearTopLevelCheckoutQuarantine(&h)
			}
			if !h.CheckoutQuarantined && len(h.CheckoutQuarantines) == 0 &&
				h.ConsecutiveFailures == 0 && h.CooldownUntil == 0 &&
				strings.TrimSpace(h.LastError) == "" && h.UpdatedAt == 0 {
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
