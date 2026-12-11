package dash

// 健康分源（gugu 三条设计借用之一）。
//
// 一条后端的“在线/健康”不再由单次探活结果直接写死：同一件事只记三路
// 独立证据，各自带自己的 generation + sequence，跨源不比较新旧（三源
// 的时钟和序号空间完全不同，比较没有意义）。展示时按固定优先级派生：
//
//	executor 拨入 > lease 探活 > relay 视图
//
// 三源都保持“只派生不存储”的在线状态：Online 是每次 Derive 现算出来的，
// 后端卡片上落的是来源与 last_seen，不落一个可长期为真的 online 布尔。
//
// 失效凭据：一次 503/超时只给对应源记一张失效凭据（invalidatedAt），
// 清凭据需要一次严格晚于失效时间、且序号前进的成功观察；在此之前旧绿
// 值一律不参与派生，dash 显示待确认而不是故障。

import (
	"sync"
	"time"
)

// HealthSource 是健康证据的来源标识。
type HealthSource string

const (
	HealthRelayView      HealthSource = "relay_view"
	HealthLeaseProbe     HealthSource = "lease_probe"
	HealthExecutorDialin HealthSource = "executor_dialin"
)

// healthSourcePriority 是派生在线态时的固定优先级；低优先级源不能覆盖高优先级源。
var healthSourcePriority = [...]HealthSource{
	HealthExecutorDialin,
	HealthLeaseProbe,
	HealthRelayView,
}

// healthRecord 是一路源的当前证据。
type healthRecord struct {
	source           HealthSource
	generation       uint64
	sequence         uint64
	seen             bool
	ok               bool      // 最近一次成功时的值；失效期间不参与派生
	lastSeenAt       time.Time // 最近一次成功观察时间
	invalidatedAt    time.Time // 最近一次 503/超时时间
	invalidationCode string    // "503"/"timeout"/...
}

// HealthLedger 按 (后端, 源) 保存证据。Collector 持有一个实例；并发的
// relay 轮询与 lease 探活各自 Observe，渲染时 Derive。
type HealthLedger struct {
	mu      sync.Mutex
	records map[string]map[HealthSource]*healthRecord
}

// HealthDerivation 是一次在线判定的结果。全是派生值，不落快照。
type HealthDerivation struct {
	Online   bool
	Source   HealthSource // Online 时给出来源名；离线时为空
	LastSeen time.Time
	Offline  time.Duration
	Pending  bool // 有源带失效凭据，正在等确认
	Unknown  bool // 有失效凭据且没有任何源能给在线结论：显示待确认，不显示故障
	Evidence int  // 有成功证据的源数量
}

// Observe 写入一条观察。返回 false 表示旧序号迟到被丢弃。
//
// 版本规则只在同一源内生效：
//   - generation 变小 → 旧代次，丢；
//   - generation 变大 → 新代次，序号归零重新计数；
//   - 同代次 sequence 不前进 → 迟到副本，丢。
//
// 失败与成功都推进序号（否则失败后的同序号成功无法越过失效凭据）。
func (h *HealthLedger) Observe(key string, src HealthSource, gen, seq uint64, ok bool, at time.Time, code string) bool {
	if h == nil || key == "" || src == "" {
		return false
	}
	if at.IsZero() {
		at = time.Now()
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.records == nil {
		h.records = make(map[string]map[HealthSource]*healthRecord)
	}
	bySrc := h.records[key]
	if bySrc == nil {
		bySrc = make(map[HealthSource]*healthRecord)
		h.records[key] = bySrc
	}
	r := bySrc[src]
	if r == nil {
		r = &healthRecord{source: src}
		bySrc[src] = r
	}
	if r.seen {
		if gen < r.generation {
			return false
		}
		if gen > r.generation {
			r.sequence = 0 // 新代次重置序号，不与上一代比较
		} else if seq <= r.sequence {
			return false // 旧序号迟到：不覆盖新值
		}
	}
	r.generation, r.sequence, r.seen = gen, seq, true
	if !ok {
		// 失效凭据：不写 ok=false（那会把一次 503 标成故障），只记凭据。
		r.invalidatedAt, r.invalidationCode = at, code
		return true
	}
	if r.invalidatedAt.IsZero() || at.After(r.invalidatedAt) {
		// 严格晚于失效时间的成功才清凭据。
		r.invalidatedAt, r.invalidationCode = time.Time{}, ""
		r.ok, r.lastSeenAt = true, at
	}
	return true
}

// Derive 按优先级现算在线态。fresh 是在线判定的新鲜窗口（例如 90s）。
func (h *HealthLedger) Derive(key string, now time.Time, fresh time.Duration) HealthDerivation {
	d := HealthDerivation{}
	if h == nil || key == "" {
		return d
	}
	if now.IsZero() {
		now = time.Now()
	}
	if fresh <= 0 {
		fresh = 90 * time.Second
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	bySrc := h.records[key]
	for _, src := range healthSourcePriority {
		r := bySrc[src]
		if r == nil || !r.seen {
			continue
		}
		if !r.invalidatedAt.IsZero() {
			d.Pending = true
			continue // 有失效凭据的源一律不参与派生，旧绿值不许冒充新值
		}
		if !r.ok {
			continue
		}
		d.Evidence++
		if r.lastSeenAt.After(d.LastSeen) {
			d.LastSeen = r.lastSeenAt
		}
		if !d.Online && now.Sub(r.lastSeenAt) <= fresh {
			d.Online, d.Source = true, src
		}
	}
	if !d.LastSeen.IsZero() && now.After(d.LastSeen) {
		d.Offline = now.Sub(d.LastSeen)
	}
	d.Unknown = d.Pending && !d.Online
	return d
}

// Invalidate 记一条失效凭据（供 relay 503 等外部事件调用）。
// 不经过 Observe 的序号门：外部事件没有 probe 的序号空间，但失效凭据
// 必须落地，否则一次 relay 503 会被同序号的成功探活盖掉。
func (h *HealthLedger) Invalidate(key string, at time.Time, code string) {
	if h == nil || key == "" {
		return
	}
	if at.IsZero() {
		at = time.Now()
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.records == nil {
		h.records = make(map[string]map[HealthSource]*healthRecord)
	}
	bySrc := h.records[key]
	if bySrc == nil {
		bySrc = make(map[HealthSource]*healthRecord)
		h.records[key] = bySrc
	}
	r := bySrc[HealthRelayView]
	if r == nil {
		r = &healthRecord{source: HealthRelayView}
		bySrc[HealthRelayView] = r
	}
	r.invalidatedAt, r.invalidationCode = at, code
	r.seen = true
}

// Clear 清掉某个后端的所有源证据（租约回收/迁移后不留幽灵状态）。
func (h *HealthLedger) Clear(key string) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.records, key)
}

// SourceLabel 给展示层用的中文来源标签。
func SourceLabel(src HealthSource) string {
	switch src {
	case HealthExecutorDialin:
		return "executor 拨入"
	case HealthLeaseProbe:
		return "租约探活"
	case HealthRelayView:
		return "relay 视图"
	default:
		return "未知源"
	}
}
