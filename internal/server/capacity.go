package server

import (
	"fmt"
	"math"
	"sync/atomic"
	"time"

	"github.com/stickland1101/bridge/internal/sysprobe"
)

// 动态会话容量。
//
// 固定的 -max-sessions 是硬顶，不是“当前能开多少”。执行端真正能接多少会话，
// 取决于宿主此刻的 MemAvailable 和自身 cgroup 的余量；把两个数取小，再按
// 每会话预算折算，得到的才是可用的动态上限。
//
// 这里只做 admission control，不修改 cgroup。systemd 的 MemoryMax/MemoryHigh
// 如果存在，会被当作硬边界参与计算；没有设置时以宿主 MemAvailable 为准。
// 这样既不会因为写死 2.4G 在空闲机器上浪费内存，也不会在紧张时继续放会话进来。

// capacityInputs 是一次内存采样。抽成结构体便于测试注入，不用真读 /proc。
type capacityInputs struct {
	HostAvailMB      int64 // /proc/meminfo 的 MemAvailable
	CgroupHeadroomMB int64 // cgroup high/max 到 working 的余量；-1 表示没有限制
	Sessions         int   // 采样瞬间已占用的会话槽位
}

// sessionCapacity 是某一刻的会话容量快照。
type sessionCapacity struct {
	Limit        int    // 当前允许的总会话槽位
	Cap          int    // -max-sessions 配置的硬顶
	Dynamic      bool   // 是否启用了动态计算
	Sessions     int    // 已占槽位（ACTIVE + SUSPENDED）
	HeadroomMB   int64  // 宿主/cgroup 余量的较小值；-1 表示未知
	BudgetMB     int64  // 扣掉 reserve 后可给新会话用的内存；-1 表示未知
	PerSessionMB int64  // 每会话预算（已乘 safety）
	Reason       string // 面板/排障用的计算说明
}

// defaultCapacityInputs 读取真实宿主/cgroup。测试会替换 Server.capProbe。
func defaultCapacityInputs() capacityInputs {
	cg := sysprobe.ReadCgroup("")
	return capacityInputs{
		HostAvailMB:      sysprobe.MemAvailableMB(),
		CgroupHeadroomMB: cg.HeadroomMB(),
	}
}

// memoryInputs 读取带 TTL 的采样，避免每个准入请求都扫 /proc。
func (s *Server) memoryInputs() capacityInputs {
	ttl := s.cfg.SessionCapacityRefresh
	if ttl <= 0 {
		ttl = 5 * time.Second
	}
	s.capMu.Lock()
	if s.capReady && time.Since(s.capAt) < ttl {
		in := s.capInputs
		s.capMu.Unlock()
		return in
	}
	s.capMu.Unlock()

	// 先记会话数，再读内存：采样期间新起的会话宁可少算，也不要多算。
	base := int(atomic.LoadInt64(&s.sessions))
	in := s.capProbe()
	in.Sessions = base
	s.capMu.Lock()
	s.capInputs = in
	s.capAt = time.Now()
	s.capReady = true
	s.capMu.Unlock()
	return in
}

// capacity 计算当前会话容量。内存采样有 TTL；采样瞬间的会话数一起缓存，
// 避免在 TTL 内把同一个 MemAvailable 重复折算成新槽位。
func (s *Server) capacity() sessionCapacity {
	used := int(atomic.LoadInt64(&s.sessions))
	cap := s.cfg.MaxSessions
	out := sessionCapacity{
		Limit:      cap,
		Cap:        cap,
		Sessions:   used,
		HeadroomMB: -1,
		BudgetMB:   -1,
	}
	if s.cfg.SessionMemMB <= 0 {
		out.Reason = "动态容量未启用（session-mem-mb=0）"
		return out
	}
	out.Dynamic = true
	out.PerSessionMB = int64(math.Ceil(float64(s.cfg.SessionMemMB) * s.cfg.SessionMemSafety))
	if out.PerSessionMB <= 0 {
		out.PerSessionMB = s.cfg.SessionMemMB
	}

	in := s.memoryInputs()
	// 宿主余量要扣 reserve；cgroup 余量本身已经扣过 working，不能再扣一次。
	hostBudget := int64(-1)
	if in.HostAvailMB > 0 {
		hostBudget = in.HostAvailMB - s.cfg.SessionMemReserveMB
		if hostBudget < 0 {
			hostBudget = 0
		}
	}
	budget := hostBudget
	if in.CgroupHeadroomMB >= 0 && (budget < 0 || in.CgroupHeadroomMB < budget) {
		budget = in.CgroupHeadroomMB
	}

	headroom := in.HostAvailMB
	if in.CgroupHeadroomMB >= 0 && (headroom <= 0 || in.CgroupHeadroomMB < headroom) {
		headroom = in.CgroupHeadroomMB
	}
	out.HeadroomMB = headroom
	out.BudgetMB = budget

	if budget < 0 || out.PerSessionMB <= 0 {
		out.Limit = cap
		out.Reason = "内存水位未知，退回固定 max_sessions"
		return out
	}

	extra := int(budget / out.PerSessionMB)
	// 用采样瞬间的会话数，而不是当前值：MemAvailable 是采样时的快照，
	// 在 TTL 内新起的会话还没反映到余量里，不能重复加分。
	base := in.Sessions
	limit := base + extra
	if limit < s.cfg.SessionMin {
		limit = s.cfg.SessionMin
	}
	// 已经超过新上限的会话不杀；只停止继续放新会话，所以展示上限至少等于在用数。
	if limit < used {
		limit = used
	}
	if limit > cap {
		limit = cap
	}
	out.Limit = limit
	out.Reason = fmt.Sprintf("base=%d + %dMB/%dMB（宿主余量=%dMB cgroup余量=%dMB reserve=%dMB）= %d，硬顶 %d",
		base, budget, out.PerSessionMB, in.HostAvailMB, in.CgroupHeadroomMB,
		s.cfg.SessionMemReserveMB, limit, cap)
	return out
}

// effectiveMaxSessions 是所有准入/展示路径的唯一入口。
func (s *Server) effectiveMaxSessions() int {
	return s.capacity().Limit
}

// tryTakeQueuedSlot 让队首在容量动态变大时立刻拿到刚出现的槽位。
// 只能由队首调用；调用方持有 waiters 中的 w。
func (s *Server) tryTakeQueuedSlot(w *slotWaiter) bool {
	s.qmu.Lock()
	defer s.qmu.Unlock()
	if len(s.waiters) == 0 || s.waiters[0] != w {
		return false
	}
	if s.slotsUsed >= s.effectiveMaxSessions() {
		return false
	}
	s.waiters[0] = nil
	s.waiters = s.waiters[1:]
	s.slotsUsed++
	atomic.StoreInt64(&s.sessions, int64(s.slotsUsed))
	s.notifyMovedLocked()
	return true
}
