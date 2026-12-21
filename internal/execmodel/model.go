// Package execmodel 是执行端画像的共享模型：调度/路由（routing）与
// 心跳遥测（heartbeat telemetry）读同一份字段定义，禁止各自再造一份。
//
// 背景（2026-12-21）：执行端有常驻云电脑/云服务器，也有 colab-lab 这类
// 带 TTL 的租约 runtime；控制面过去靠多个探活者各自轮询同一批目标，
// 数据互不共享。本包只定义“一台执行端是什么”，不负责采集、传输或判活：
//
//   - Descriptor：一帧执行端画像（资源、会话、来源、租约、能力）。
//   - Frame / Config：推送遥测的线格式与控制面下发的采样参数。
//   - Record / Evaluate：带滞回的状态机（UNKNOWN/HEALTHY/SUSPECT/DEAD）。
//
// 缺失值一律用指针 nil 表示“未知”，绝不伪造 0；真实 0（例如 load1=0、
// 在跑会话 0）必须保留为 0。租约类执行端的 Source 是 colab_lab，常驻
// 执行端是 resident；旧执行端不上报时消费者按 UNKNOWN 处理，不判死。
package execmodel

import "strings"

// Source 是执行端的来源形态：常驻机器还是带 TTL 的租约 runtime。
type Source string

const (
	// SourceResident 是常驻云电脑/云服务器（无租约 TTL）。
	SourceResident Source = "resident"
	// SourceColabLab 是 colab-lab 管理的租约执行端（colab/kaggle/modelscope 等）。
	SourceColabLab Source = "colab_lab"
	// SourceUnknown 是旧执行端或字段缺失：既不能当常驻，也不能当租约。
	SourceUnknown Source = "unknown"
)

// NormalizeSource 把任意输入收敛到三个合法值之一。
func NormalizeSource(s Source) Source {
	switch Source(strings.ToLower(strings.TrimSpace(string(s)))) {
	case SourceResident:
		return SourceResident
	case SourceColabLab, "colab", "lease", "leased":
		return SourceColabLab
	default:
		return SourceUnknown
	}
}

// Lease 是运行时租约身份。常驻执行端为空；租约执行端至少带 Kind/ID，
// 有 TTL 时带 ExpiresAtMS（Unix 毫秒）。
type Lease struct {
	Kind        string `json:"kind,omitempty"`          // colab/kaggle/modelscope/...
	ID          string `json:"id,omitempty"`            // 租约标识
	Status      string `json:"status,omitempty"`        // starting|active|stopping|...
	ExpiresAtMS int64  `json:"expires_at_ms,omitempty"` // 0 表示无 TTL/未知
	Accelerator string `json:"accelerator,omitempty"`   // CPU/T4/...
}

// Empty 报告租约是否完全没有信息。
func (l Lease) Empty() bool {
	return strings.TrimSpace(l.Kind) == "" && strings.TrimSpace(l.ID) == "" &&
		l.ExpiresAtMS <= 0 && strings.TrimSpace(l.Status) == ""
}

// Descriptor 是一台执行端的当前画像。所有资源字段可空：nil=没有测到，
// 不是 0。Name 必填（同一 relay 后端名）。
type Descriptor struct {
	Name            string   `json:"name"`
	Host            string   `json:"host,omitempty"`
	OS              string   `json:"os,omitempty"`
	Version         string   `json:"version,omitempty"`
	UptimeS         *int64   `json:"uptime_s,omitempty"`
	CPUCores        *int     `json:"cpu_cores,omitempty"`
	MemTotalMB      *int64   `json:"mem_total_mb,omitempty"`
	MemAvailMB      *int64   `json:"mem_avail_mb,omitempty"`
	Load1           *float64 `json:"load1,omitempty"`
	RunningSessions *int64   `json:"running_sessions,omitempty"`
	Source          Source   `json:"source"`
	Lease           Lease    `json:"lease,omitempty"`
	Capabilities    []string `json:"capabilities,omitempty"`
}

// Normalize 收敛来源并清理空白名字/能力项；幂等。
func (d Descriptor) Normalize() Descriptor {
	d.Name = strings.TrimSpace(d.Name)
	d.Host = strings.TrimSpace(d.Host)
	d.OS = strings.TrimSpace(d.OS)
	d.Version = strings.TrimSpace(d.Version)
	d.Source = NormalizeSource(d.Source)
	if d.Source == SourceUnknown && !d.Lease.Empty() {
		// 有租约字段却没说来源：按租约执行端处理，避免把带 TTL 的机器
		// 误当常驻（调度侧会因此少算一条稳定性约束）。
		d.Source = SourceColabLab
	}
	if d.Lease.ExpiresAtMS < 0 {
		d.Lease.ExpiresAtMS = 0
	}
	d.Lease.Kind = strings.TrimSpace(d.Lease.Kind)
	d.Lease.ID = strings.TrimSpace(d.Lease.ID)
	d.Lease.Status = strings.TrimSpace(d.Lease.Status)
	d.Lease.Accelerator = strings.TrimSpace(d.Lease.Accelerator)
	if len(d.Capabilities) > 0 {
		seen := make(map[string]bool, len(d.Capabilities))
		out := make([]string, 0, len(d.Capabilities))
		for _, c := range d.Capabilities {
			c = strings.TrimSpace(c)
			if c == "" || seen[c] {
				continue
			}
			seen[c] = true
			out = append(out, c)
		}
		d.Capabilities = out
	}
	return d
}

// LeaseExpired 报告租约在 nowMS 时是否已到期；无 TTL 时返回 false（未知≠过期）。
func (d Descriptor) LeaseExpired(nowMS int64) bool {
	return d.Lease.ExpiresAtMS > 0 && nowMS >= d.Lease.ExpiresAtMS
}

// FrameVersion 是遥测帧的线格式版本。字段只增不改；消费者必须忽略未知字段。
const FrameVersion = 1

// Frame 是执行端主动推送的一帧遥测。
type Frame struct {
	V        int        `json:"v"`
	Seq      uint64     `json:"seq"`        // 单调递增，消费者据此丢弃迟到/重复帧
	SentAtMS int64      `json:"sent_at_ms"` // 执行端发送时刻（Unix 毫秒）
	Executor Descriptor `json:"executor"`
}

// Normalize 补版本并收敛描述符。
func (f Frame) Normalize() Frame {
	if f.V <= 0 {
		f.V = FrameVersion
	}
	f.Executor = f.Executor.Normalize()
	return f
}

// Config 是控制面下发给执行端的采样参数。零值字段取默认；消费者与生产者
// 都用 Normalized()，保证两端对 stale/suspect 的口径一致。
type Config struct {
	IntervalMS     int64 `json:"interval_ms,omitempty"`
	JitterPct      int   `json:"jitter_pct,omitempty"`
	SuspectAfterMS int64 `json:"suspect_after_ms,omitempty"`
	StaleAfterMS   int64 `json:"stale_after_ms,omitempty"`
	RecoverAfterMS int64 `json:"recover_after_ms,omitempty"`
}

const (
	// DefaultInterval 是期 1 的起步推送间隔。
	DefaultInterval = 15_000
	// MinInterval/MaxInterval 给“可调”划出安全范围：太快会放大会话隧道
	// 上的控制帧开销，太慢则失去判活意义。
	MinInterval = 1_000
	MaxInterval = 10 * 60_000
	// DefaultJitterPct 是默认抖动比例（±20%），避免一批执行端同拍上报。
	DefaultJitterPct = 20
	// MaxJitterPct 限制抖动上限，保证 stale=3x 的判定仍有意义。
	MaxJitterPct = 50
)

// Normalized 填默认并裁剪范围。suspect/stale/recover 未显式给出时按间隔派生：
// suspect=2x、stale=3x（任务口径）、recover=2x（恢复须持续健康）。
func (c Config) Normalized() Config {
	if c.IntervalMS <= 0 {
		c.IntervalMS = DefaultInterval
	}
	if c.IntervalMS < MinInterval {
		c.IntervalMS = MinInterval
	}
	if c.IntervalMS > MaxInterval {
		c.IntervalMS = MaxInterval
	}
	if c.JitterPct < 0 {
		c.JitterPct = 0
	}
	if c.JitterPct > MaxJitterPct {
		c.JitterPct = MaxJitterPct
	}
	if c.SuspectAfterMS <= 0 {
		c.SuspectAfterMS = 2 * c.IntervalMS
	}
	if c.StaleAfterMS <= 0 {
		c.StaleAfterMS = 3 * c.IntervalMS
	}
	if c.StaleAfterMS < c.SuspectAfterMS {
		c.StaleAfterMS = c.SuspectAfterMS
	}
	if c.RecoverAfterMS <= 0 {
		c.RecoverAfterMS = 2 * c.IntervalMS
	}
	return c
}
