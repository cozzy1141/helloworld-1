package dash

import "strings"

// SourceMode 是数据源运行模式（与数据新鲜度 status 正交）：
// active 正常计入聚合与报警；cold_standby 冷备（如 Colab ensure 关、
// 脚本运行）保留分母灰标、不进最差聚合；disabled 停用/已移除
// （Kaggle 移除、设备停用）不计聚合，kaggle 更不出池/不出信封。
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

// DefaultPoolModes 是生产默认：Kaggle 已移除、Colab 冷备（脚本运行）、
// 设备停用。恢复任一源 = 配置改回 active 重部署（lifecycle 恢复路径）。
func DefaultPoolModes() PoolModes {
	return PoolModes{
		OverviewPoolKaggle: SourceModeDisabled,
		OverviewPoolColab:  SourceModeColdStandby,
		OverviewPoolDevice: SourceModeDisabled,
	}
}

// ParsePoolModes 解析 "colab:cold_standby"（亦认 k=v）。
// 空串 = DefaultPoolModes；"off"/"none" = 其余全 active（回滚口，
// kaggle 已移除恒 disabled，配置残留不复活）；非法条目忽略不崩。
func ParsePoolModes(s string) PoolModes {
	s = strings.TrimSpace(s)
	if strings.EqualFold(s, "off") || strings.EqualFold(s, "none") {
		return PoolModes{OverviewPoolKaggle: SourceModeDisabled}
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
		mode := SourceMode(strings.ToLower(strings.TrimSpace(kv[1])))
		if key == OverviewPoolKaggle {
			continue // 已移除：配置残留不复活
		}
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
	if key == OverviewPoolKaggle || strings.HasSuffix(key, "."+OverviewPoolKaggle) {
		return SourceModeDisabled // 已移除恒停用，与配置无关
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

// isRemovedKaggleSource 判断信封是否属已移除的 kaggle 源（恒删）。
func isRemovedKaggleSource(source string) bool {
	return source == "provider_status.kaggle" || source == "three_pool.kaggle"
}

// normalizeDataSourceModes 把 mode 叠到信封清单：
//   - kaggle disabled：provider_status.kaggle 信封整条移除（无残留）；
//   - 非 active 源：expected=false，呈现 status=mode（冷备/停用），
//     原 error/detail 保留在 Detail 供诊断，不计 badSources；
//   - session_transcripts 路径缺失（未观测）且未显式 active：标停用，
//     非 Error/NoData；显式 active 时缺失仍 no_data 显形；
//   - active 源原样（真故障 error/no_data/stale 不吞）。
func normalizeDataSourceModes(envs []DataSourceEnvelope, modes PoolModes) []DataSourceEnvelope {
	if modes == nil {
		out := make([]DataSourceEnvelope, 0, len(envs))
		for _, e := range envs {
			if !isRemovedKaggleSource(e.Source) {
				out = append(out, e)
			}
		}
		return out
	}
	out := make([]DataSourceEnvelope, 0, len(envs))
	for _, e := range envs {
		mode := modes.Mode(e.Source)
		if e.Source == "session_transcripts" && !e.Observed && mode == SourceModeActive &&
			modes["transcripts"] == "" && modes["session_transcripts"] == "" {
			// 转录路径缺失：预期无数据标停用（挂载接线见 compose/spec）。
			mode = SourceModeDisabled
		}
		if isRemovedKaggleSource(e.Source) {
			continue // 已移除信封整条删，与配置无关
		}
		if e.Source == "provider_status" && !modes.active(OverviewPoolColab) {
			// 期望池全非 active：聚合源随 colab 冷备呈现，不报 No Data。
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
// 聚合只计 active 池；kaggle disabled 出池移除；colab 冷备保留分母、
// 标签脚本运行、online>0 自动回 ok；device disabled 保留 chip 灰标。
func applyPoolModes(ov *OverviewSummary, modes PoolModes) {
	if ov == nil {
		return
	}
	if modes == nil {
		kept := ov.Pools[:0]
		for _, p := range ov.Pools {
			if p.Pool != OverviewPoolKaggle {
				kept = append(kept, p)
			}
		}
		ov.Pools = kept
		ov.DataSources = normalizeDataSourceModes(ov.DataSources, nil)
		return
	}
	kept := ov.Pools[:0]
	for _, p := range ov.Pools {
		mode := modes.Mode(p.Pool)
		p.Mode = string(mode)
		if p.Pool == OverviewPoolKaggle {
			continue
		}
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
