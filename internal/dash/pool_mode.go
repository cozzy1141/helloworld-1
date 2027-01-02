package dash

import "strings"

// SourceMode 是数据源运行模式（与数据新鲜度 status 正交）：
// active 正常计入聚合与报警；cold_standby 冷备（如 Colab ensure 关、
// 脚本运行）保留分母灰标、不进最差聚合；disabled 停用/未接线/未启用
// （设备停用、codeg 未接线、modelscope 未启用）不计聚合、不报 Error。
// 已移除的旧供给源不出池/不出信封/不出卡（isRemovedProviderKey）。
// 单一配置真相：cmd -pool-modes / env BRIDGE_DASH_POOL_MODES，
// overview、data_envelope、page.html 同读此口径，禁各处硬编码清单。
type SourceMode string

const (
	SourceModeActive      SourceMode = "active"
	SourceModeColdStandby SourceMode = "cold_standby"
	SourceModeDisabled    SourceMode = "disabled"
)

// PoolModes 是 pool/source key -> mode。nil 表示未配置（旧口径全 active、
// 四池不变）；非 nil 时未列出的 key 为 active。
type PoolModes map[string]SourceMode

// DefaultPoolModes 是生产默认：Colab 冷备（脚本运行）、设备停用，
// 非池源 codeg 未接线停用、modelscope 未启用（预期无数据不计 Error
// 源；观测到 ok 仍显 ok，只是不 expected）。恢复任一源 = 配置改回
// active（codeg 还须注入 token/宿主地址接线）重部署。
func DefaultPoolModes() PoolModes {
	return PoolModes{
		OverviewPoolColab:   SourceModeColdStandby,
		OverviewPoolDevice:  SourceModeDisabled,
		"codeg_connections": SourceModeDisabled,
		"modelscope-cn":     SourceModeDisabled,
		"modelscope-ai":     SourceModeDisabled,
	}
}

// removedProviderKey 是已彻底移除的旧供给源 key（迁移兼容读唯一字面量
// 处）：历史配置/文件/卡片读到时容忍忽略或过滤，永不复活池/信封/卡。
// 历史 DB 行兼容读在 bridgedb 层保留 CHECK（见 schema 迁移注释）。
const removedProviderKey = "kaggle"

func isRemovedProviderKey(key string) bool {
	return strings.EqualFold(strings.TrimSpace(key), removedProviderKey)
}

// sourceBaseKey 剥掉信封源的聚合前缀（provider_status./three_pool.），
// 得到池/源本体 key；Mode 与信封规范化共用同一口径。
func sourceBaseKey(key string) string {
	key = strings.ToLower(strings.TrimSpace(key))
	for _, prefix := range []string{"provider_status.", "three_pool."} {
		key = strings.TrimPrefix(key, prefix)
	}
	return key
}

func isRemovedSource(source string) bool {
	return isRemovedProviderKey(sourceBaseKey(source))
}

// filterRemovedProviderCards 摘掉已移除源的旧卡（legacy backends.json /
// DB components 残留）：kind/provider/provider_kind/runtime_kind 命中
// 或名字以旧源名为前缀的卡不出明细，运营清配置后自然消失。
func filterRemovedProviderCards(cards []Backend) []Backend {
	out := cards[:0]
	for _, c := range cards {
		if isRemovedProviderKey(c.Kind) || isRemovedProviderKey(c.Provider) ||
			isRemovedProviderKey(c.ProviderKind) || isRemovedProviderKey(c.RuntimeKind) ||
			strings.HasPrefix(strings.ToLower(strings.TrimSpace(c.Name)), removedProviderKey) {
			continue
		}
		out = append(out, c)
	}
	return out
}

// ParsePoolModes 解析 "colab:cold_standby,device:disabled"（亦认 k=v）。
// 空串 = DefaultPoolModes；"off"/"none" = 全 active（回滚口）；
// 非法条目忽略不崩，合法条目覆盖默认。
func ParsePoolModes(s string) PoolModes {
	s = strings.TrimSpace(s)
	if strings.EqualFold(s, "off") || strings.EqualFold(s, "none") {
		return PoolModes{}
	}
	out := DefaultPoolModes()
	if s == "" {
		return out
	}
	for _, part := range strings.Split(s, ",") {
		kv := strings.FieldsFunc(part, func(r rune) bool { return r == ':' || r == '=' })
		if len(kv) != 2 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(kv[0]))
		if isRemovedProviderKey(key) {
			continue // 旧配置残留：容忍忽略，不复活已移除源
		}
		mode := SourceMode(strings.ToLower(strings.TrimSpace(kv[1])))
		switch mode {
		case SourceModeActive, SourceModeColdStandby, SourceModeDisabled:
			out[key] = mode
		}
	}
	return out
}

// Mode 返回 key 的模式；别名 transcripts=session_transcripts、
// provider_status.<pool>=<pool>。nil/未列出 = active。
func (m PoolModes) Mode(key string) SourceMode {
	key = strings.ToLower(strings.TrimSpace(key))
	if isRemovedSource(key) {
		return SourceModeDisabled // 已移除源恒停用，配置不能复活
	}
	if m == nil {
		return SourceModeActive
	}
	if mode, ok := m[key]; ok {
		return mode
	}
	switch key {
	case "session_transcripts":
		if mode, ok := m["transcripts"]; ok {
			return mode
		}
	default:
		for _, prefix := range []string{"provider_status.", "three_pool."} {
			if strings.HasPrefix(key, prefix) {
				if mode, ok := m[strings.TrimPrefix(key, prefix)]; ok {
					return mode
				}
			}
		}
	}
	return SourceModeActive
}

func (m PoolModes) active(key string) bool { return m.Mode(key) == SourceModeActive }

// normalizeDataSourceModes 把 mode 叠到信封清单：
//   - 已移除源信封整条移除（无残留）；
//   - 非 active 源：expected=false，呈现 status=mode（冷备/停用），
//     原 error/detail 保留在 Detail 供诊断，不计 badSources；
//   - session_transcripts 未观测且非 error：标停用（预期无数据）；
//     真 error（权限等）保留红，不被停用吞掉；
//   - queue/lane_queue 未观测（no_data）是预期空态，标停用不红（fix3；
//     真 error 保留红，显式配置 active 尊重配置）；
//   - active 源原样（真故障 error/no_data/stale 不吞）。
// unobservedQueueSource 是 queue/lane_queue 未观测预期空态判定（含已标
// disabled 的幂等重入）；真 error 不在此列，保留红。
func unobservedQueueSource(e DataSourceEnvelope) bool {
	return (e.Source == "queue" || e.Source == "lane_queue") && !e.Observed &&
		(e.Status == DataSourceStatusNoData || e.Status == string(SourceModeDisabled))
}

func normalizeDataSourceModes(envs []DataSourceEnvelope, modes PoolModes) []DataSourceEnvelope {
	out := make([]DataSourceEnvelope, 0, len(envs))
	for _, e := range envs {
		if isRemovedSource(e.Source) {
			continue // 已移除源信封恒摘除，与 modes 是否注入无关
		}
		if modes == nil {
			out = append(out, e)
			continue
		}
		mode := modes.Mode(e.Source)
		if e.Source == "session_transcripts" && !e.Observed &&
			e.Status != DataSourceStatusError && mode == SourceModeActive &&
			modes["transcripts"] == "" && modes["session_transcripts"] == "" {
			// 转录路径缺失：预期无数据标停用（挂载接线见 compose/spec）。
			mode = SourceModeDisabled
		}
		if unobservedQueueSource(e) && mode == SourceModeActive && modes[e.Source] == "" {
			// heavy-queue/lane 队列未部署或未观测：预期空态灰字停用（幂等：已标 disabled 再规范化不写回 active），
			// 不计 No Data/Error 源（S8）；真 error 上面已排除。
			mode = SourceModeDisabled
		}
		if e.Source == "provider_status" && !modes.active(OverviewPoolColab) {
			// 期望池非 active：聚合源随 colab 冷备呈现，不报 No Data。
			mode = modes.Mode(OverviewPoolColab)
		}
		e.Mode = string(mode)
		if mode != SourceModeActive {
			e.Expected = false
			if e.Status != DataSourceStatusOK {
				if e.Error != "" && !strings.Contains(e.Detail, e.Error) {
					e.Detail = strings.TrimSpace(e.Detail + " " + e.Error)
				}
				e.Error = ""
				e.Status = string(mode)
			}
		}
		out = append(out, e)
	}
	return out
}

// applyPoolModes 在聚合完成后叠 mode 并重算总计/最差状态：
// 聚合只计 active 池；colab 冷备保留分母、标签脚本运行、online>0
// 自动回 ok；device disabled 保留 chip 灰标。
func applyPoolModes(ov *OverviewSummary, modes PoolModes) {
	if ov == nil || modes == nil {
		return
	}
	kept := ov.Pools[:0]
	for _, p := range ov.Pools {
		if isRemovedProviderKey(p.Pool) {
			continue
		}
		mode := modes.Mode(p.Pool)
		p.Mode = string(mode)
		if mode != SourceModeActive {
			p.Incomplete = false
			p.IncompleteNote = ""
			p.DataSourceMissing = false
			p.DataSourceStale = false
			p.SupplyStatus = string(mode)
			p.SupplyError = ""
			if p.Pool == OverviewPoolColab && mode == SourceModeColdStandby {
				p.Label = "脚本运行"
			}
			if mode == SourceModeColdStandby && p.Online > 0 {
				p.SessionsStatus = DataSourceStatusOK
				p.SessionsError = ""
			} else {
				p.SessionsStatus = string(mode)
			}
		}
		kept = append(kept, p)
	}
	ov.Pools = kept
	ov.DataSources = normalizeDataSourceModes(ov.DataSources, modes)

	ov.Online, ov.Offline, ov.Total, ov.MaxJobs, ov.MaxSessions = 0, 0, 0, 0, 0
	ov.Active, ov.Sessions = 0, 0
	ov.Incomplete, ov.DataSourceMissing, ov.DataSourceStale, ov.MaxSessionsUnknown = false, false, false, false
	ov.IncompletePools, ov.DataSourceMissingPools, ov.DataSourceStalePools = nil, nil, nil
	ov.SessionsStatus, ov.SessionsError = DataSourceStatusOK, ""
	supplyWorst := ""
	for i := range ov.Pools {
		p := &ov.Pools[i]
		if !modes.active(p.Pool) {
			continue
		}
		ov.Online += p.Online
		ov.Offline += p.Offline
		ov.Total += p.Total
		ov.Active += p.Active
		ov.MaxJobs += p.MaxJobs
		ov.Sessions += p.Sessions
		ov.MaxSessions += p.MaxSessions
		if p.MaxSessionsUnknown {
			ov.MaxSessionsUnknown = true
		}
		if p.DataSourceMissing {
			ov.DataSourceMissing = true
			ov.DataSourceMissingPools = append(ov.DataSourceMissingPools, p.Pool)
		}
		if p.DataSourceStale {
			ov.DataSourceStale = true
			ov.DataSourceStalePools = append(ov.DataSourceStalePools, p.Pool)
		}
		if p.Incomplete {
			ov.Incomplete = true
			ov.IncompletePools = append(ov.IncompletePools, p.Pool)
		}
		if statusSeverity(p.SessionsStatus) > statusSeverity(ov.SessionsStatus) {
			ov.SessionsStatus = p.SessionsStatus
			ov.SessionsError = p.SessionsError
		}
		if statusSeverity(p.SupplyStatus) > statusSeverity(supplyWorst) {
			supplyWorst = p.SupplyStatus
		}
	}
	if supplyWorst != "" {
		ov.SupplyStatus = supplyWorst
	} else if ov.SupplyStatus == "error" && ov.SupplyError != "" {
		// SupplyErr 只打 active 池；无 active 供给池时不报 error。
		hasActive := false
		for i := range ov.Pools {
			if modes.active(ov.Pools[i].Pool) && ov.Pools[i].SupplyStatus == "error" {
				hasActive = true
			}
		}
		if !hasActive {
			ov.SupplyStatus, ov.SupplyError = DataSourceStatusOK, ""
		}
	}
}

// statusSeverity 是 error>no_data>stale>ok 的单一严重度表（蓝重构：
// sessions 与 supply 共用，删两处手写嵌套判定）。
func statusSeverity(status string) int {
	switch status {
	case DataSourceStatusError:
		return 3
	case DataSourceStatusNoData:
		return 2
	case DataSourceStatusStale:
		return 1
	}
	return 0
}
