package dash

import (
	"strconv"
	"strings"
)

// OverviewSummary 是概览瓦片的服务端口径汇总。
//
// 为什么在服务端算而不是让前端从 backends 随手相加：
//   - 在线/离线、隐藏排除、同 URL 别名去重必须和卡片列表同源；
//   - 概览必须覆盖全部池（local + Colab 租约 + Kaggle + 设备），
//     不能只看到 backends.json 里的设备卡；
//   - 任一池有探活失败的卡片时显式标 Incomplete，不能把未知容量静默当 0。
//
// 会话权威口径：执行端 /v1/health 的 sessions（当前占用会话槽的活跃会话数，
// 上限 max_sessions 为执行端按 BRIDGE_SESSION_MEM_MB 现算的有效上限）。
// exec 任务槽 active/max_jobs 是另一条口径，二者分开累计、不混算。
// local 卡片的 sessions 来自本地活租约，max_sessions 来自调度策略
// max_local_cli，这是本地合成健康检查的唯一等价口径。
// /v1/health.resumable_sessions 含冻结/排队但仍保留的会话，不占当前槽位，
// 不用作概览的“会话占用”分母/分子。
const overviewSessionScope = "executor /v1/health sessions（活跃会话槽，动态上限取 max_sessions）；exec active/max_jobs 单列，不与会话混算"

const (
	OverviewPoolColab  = "colab"
	OverviewPoolKaggle = "kaggle"
	OverviewPoolLocal  = "local"
	OverviewPoolDevice = "device"
)

var overviewPoolOrder = []string{
	OverviewPoolColab,
	OverviewPoolKaggle,
	OverviewPoolLocal,
	OverviewPoolDevice,
}

var overviewPoolLabels = map[string]string{
	OverviewPoolColab:  "Colab 租约",
	OverviewPoolKaggle: "Kaggle",
	OverviewPoolLocal:  "本地",
	OverviewPoolDevice: "设备",
}

// OverviewPool 是单个供给池的概览拆分。所有数值只统计该池内在线、
// 可见、经 URL 去重后的卡片；Offline 只用于解释缺口的来源。
type OverviewPool struct {
	Pool               string `json:"pool"`
	Label              string `json:"label"`
	Online             int    `json:"online"`
	Offline            int    `json:"offline"`
	Total              int    `json:"total"`
	Active             int64  `json:"active"`
	MaxJobs            int    `json:"max_jobs"`
	Sessions           int64  `json:"sessions"`
	MaxSessions        int    `json:"max_sessions"`
	MaxSessionsUnknown bool   `json:"max_sessions_unknown,omitempty"`
	Incomplete         bool   `json:"incomplete"`
	IncompleteNote     string `json:"incomplete_note,omitempty"`
	Failed             int    `json:"failed,omitempty"`
	Deduplicated       int    `json:"deduplicated,omitempty"`
}

// OverviewSummary 是概览所有瓦片与按池拆分的数据源；Total/各计数恒等于
// Pools 对应字段之和（别名去重和隐藏排除都发生在分配池之前）。
type OverviewSummary struct {
	Online             int            `json:"online"`
	Offline            int            `json:"offline"`
	Hidden             int            `json:"hidden"`
	Total              int            `json:"total"`
	Deduplicated       int            `json:"deduplicated,omitempty"`
	Active             int64          `json:"active"`
	MaxJobs            int            `json:"max_jobs"`
	Sessions           int64          `json:"sessions"`
	MaxSessions        int            `json:"max_sessions"`
	MaxSessionsUnknown bool           `json:"max_sessions_unknown,omitempty"`
	Pools              []OverviewPool `json:"pools"`
	Incomplete         bool           `json:"incomplete"`
	IncompletePools    []string       `json:"incomplete_pools,omitempty"`
	SessionScope       string         `json:"session_scope"`
}

// aggregateOverview 从 Snapshot 的最终卡片列表计算概览。
//
// 入参必须已经叠加了隐藏标记与删除任务（Snapshot() 在读取时叠加）：
//   - Hidden 卡不进入任何计数（与卡片列表默认视图一致）；
//   - DeviceOp.state=="deleted" 的卡也不再进入（卡片列表 6 秒后移除它）；
//   - 同一 URL（忽略大小写与末尾斜杠）只算一次，后出现的别名跳过；
//   - 每张卡只归属一个池，保证总计恒等于四池拆分之和。
//
// 探活失败（OK=false，包括 503/超时/连接拒绝/画像不可用）的卡不计入
// 容量与会话，但会让所属池 Incomplete=true，并在总览上标出，避免把
// “没探到”显示成一个可信的 0。
func aggregateOverview(backends []Backend) *OverviewSummary {
	ov := &OverviewSummary{
		Pools:        make([]OverviewPool, 0, len(overviewPoolOrder)),
		SessionScope: overviewSessionScope,
	}
	poolIdx := make(map[string]int, len(overviewPoolOrder))
	for _, key := range overviewPoolOrder {
		poolIdx[key] = len(ov.Pools)
		ov.Pools = append(ov.Pools, OverviewPool{
			Pool:  key,
			Label: overviewPoolLabels[key],
		})
	}

	seenURL := make(map[string]bool, len(backends))
	for i := range backends {
		b := &backends[i]
		if b.Hidden {
			ov.Hidden++
			continue
		}
		if b.DeviceOp != nil && b.DeviceOp.State == "deleted" {
			continue
		}
		pool := overviewPoolOf(b)
		p := &ov.Pools[poolIdx[pool]]
		key := overviewURLKey(b.URL)
		if key != "" {
			if seenURL[key] {
				ov.Deduplicated++
				p.Deduplicated++
				continue
			}
			seenURL[key] = true
		}

		p.Total++
		if !b.OK {
			p.Offline++
			p.Failed++
			p.Incomplete = true
			continue
		}
		p.Online++
		p.Active += b.Active
		p.MaxJobs += b.MaxJobs
		p.Sessions += b.Sessions
		p.MaxSessions += b.MaxSessions
		if b.MaxSessionsUnknown {
			p.MaxSessionsUnknown = true
		}
	}

	// 总计从拆分回加，结构上保证 Total = sum(Pools)。
	for i := range ov.Pools {
		p := &ov.Pools[i]
		ov.Online += p.Online
		ov.Offline += p.Offline
		ov.Total += p.Total
		ov.Active += p.Active
		ov.MaxJobs += p.MaxJobs
		ov.Sessions += p.Sessions
		ov.MaxSessions += p.MaxSessions
		if p.MaxSessionsUnknown {
			ov.MaxSessionsUnknown = true
			p.Incomplete = true
		}
		if p.Incomplete {
			ov.Incomplete = true
			ov.IncompletePools = append(ov.IncompletePools, p.Pool)
			notes := make([]string, 0, 2)
			if p.Failed > 0 {
				notes = append(notes, "探活失败 "+strconv.Itoa(p.Failed)+" 张卡（数值未计入，数据不完整）")
			}
			if p.MaxSessionsUnknown {
				notes = append(notes, "会话上限未知（provider sessions.max 为空，未按 0 计）")
			}
			if len(notes) > 0 {
				p.IncompleteNote = strings.Join(notes, "；")
			} else {
				p.IncompleteNote = "数据不完整"
			}
		}
	}
	return ov
}

// overviewURLKey 归一化用于别名去重的 URL：同 URL 只算一次。
func overviewURLKey(raw string) string {
	u := strings.TrimSpace(strings.ToLower(raw))
	u = strings.TrimRight(u, "/")
	return u
}

// overviewPoolOf 把一张卡归入唯一供给池。
func overviewPoolOf(b *Backend) string {
	name := strings.ToLower(strings.TrimSpace(b.Name))
	if b.Local || name == "local" {
		return OverviewPoolLocal
	}
	if isKindOrProvider(b.Kind, "colab") ||
		isKindOrProvider(b.Provider, "colab") ||
		isKindOrProvider(b.ProviderKind, "colab") ||
		isKindOrProvider(b.RuntimeKind, "colab") ||
		strings.HasPrefix(name, "colab") {
		return OverviewPoolColab
	}
	if isKindOrProvider(b.Kind, "kaggle") ||
		isKindOrProvider(b.Provider, "kaggle") ||
		isKindOrProvider(b.ProviderKind, "kaggle") ||
		isKindOrProvider(b.RuntimeKind, "kaggle") ||
		strings.HasPrefix(name, "kaggle") {
		return OverviewPoolKaggle
	}
	return OverviewPoolDevice
}

func isKindOrProvider(value, want string) bool {
	return strings.EqualFold(strings.TrimSpace(value), want)
}
