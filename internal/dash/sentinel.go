package dash

import (
	"encoding/json"
	"os"
)

// 哨兵标记来源状态：missing 文件不存在 / legacy 旧 lease_id 单值格式 /
// current SNT-3 leases 字典格式 / invalid 文件损坏。缺失或损坏时静默降级，
// 页面不显示徽标，API 只暴露来源状态，不报错。
const (
	SentinelMissing = "missing"
	SentinelLegacy  = "legacy"
	SentinelCurrent = "current"
	SentinelInvalid = "invalid"
)

// SentinelLease 是标记中单个租约的记录（SNT-3 leases 字典的一行）。
type SentinelLease struct {
	Provider string `json:"provider,omitempty"`
	Slot     int    `json:"slot,omitempty"`
	Mode     string `json:"mode,omitempty"` // busy / idle / record
	Since    int64  `json:"since,omitempty"`
}

// SentinelMarker 是哨兵标记文件的双格式统一视图。
type SentinelMarker struct {
	Source string                   `json:"source"`
	Leases map[string]SentinelLease `json:"leases,omitempty"`
}

// loadSentinelMarker 双格式解析哨兵标记：当前格式 {"leases": {...}} 字典，
// 旧格式 {"lease_id": "..."} 单租约（provider/slot/mode/since 可选）。
func loadSentinelMarker(path string) SentinelMarker {
	if path == "" {
		return SentinelMarker{Source: SentinelMissing}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return SentinelMarker{Source: SentinelMissing}
	}
	var doc map[string]json.RawMessage
	if err := json.Unmarshal(raw, &doc); err != nil {
		return SentinelMarker{Source: SentinelInvalid}
	}
	if lz, ok := doc["leases"]; ok {
		var rows map[string]SentinelLease
		if err := json.Unmarshal(lz, &rows); err != nil || rows == nil {
			return SentinelMarker{Source: SentinelInvalid}
		}
		return SentinelMarker{Source: SentinelCurrent, Leases: rows}
	}
	var legacy struct {
		LeaseID  string `json:"lease_id"`
		Provider string `json:"provider"`
		Slot     int    `json:"slot"`
		Mode     string `json:"mode"`
		Since    int64  `json:"since"`
		Started  int64  `json:"started"`
	}
	if err := json.Unmarshal(raw, &legacy); err != nil {
		return SentinelMarker{Source: SentinelInvalid}
	}
	if legacy.LeaseID == "" {
		return SentinelMarker{Source: SentinelInvalid}
	}
	since := legacy.Since
	if since == 0 {
		since = legacy.Started
	}
	mode := legacy.Mode
	if mode == "" {
		mode = "busy"
	}
	return SentinelMarker{Source: SentinelLegacy, Leases: map[string]SentinelLease{
		legacy.LeaseID: {Provider: legacy.Provider, Slot: legacy.Slot, Mode: mode, Since: since},
	}}
}
