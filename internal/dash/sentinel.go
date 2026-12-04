package dash

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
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

// sentinelMarkerPath 默认 ~/.local/state/colab-lab/kaggle-sentinel.json，
// 可被 COLAB_LAB_SENTINEL_STATE 覆盖（与 colab-lab harness/sentinel.py 对齐）。
func sentinelMarkerPath() string {
	if v := os.Getenv("COLAB_LAB_SENTINEL_STATE"); v != "" {
		return v
	}
	h, err := os.UserHomeDir()
	if err != nil || h == "" {
		return ""
	}
	return filepath.Join(h, ".local", "state", "colab-lab", "kaggle-sentinel.json")
}

// kaggleBudgetPath 默认 ~/.local/state/colab-lab/kaggle-lease-budget.json，
// 可被 BRIDGE_KAGGLE_BUDGET 覆盖；只读加载，不存在时返回空预算。
func kaggleBudgetPath() string {
	if v := os.Getenv("BRIDGE_KAGGLE_BUDGET"); v != "" {
		return v
	}
	h, err := os.UserHomeDir()
	if err != nil || h == "" {
		return ""
	}
	return filepath.Join(h, ".local", "state", "colab-lab", "kaggle-lease-budget.json")
}

// humanDuration 把秒数格式化为人话时长，用于 queue_latency 等展示。
func humanDuration(seconds int64) string {
	if seconds < 0 {
		seconds = 0
	}
	if seconds < 60 {
		return fmt.Sprintf("%d秒", seconds)
	}
	m := seconds / 60
	if m < 60 {
		s := seconds % 60
		if s == 0 {
			return fmt.Sprintf("%d分钟", m)
		}
		return fmt.Sprintf("%d分%d秒", m, s)
	}
	h := m / 60
	m %= 60
	if h < 24 {
		if m == 0 {
			return fmt.Sprintf("%d小时", h)
		}
		return fmt.Sprintf("%d小时%d分", h, m)
	}
	d := h / 24
	h %= 24
	if h == 0 {
		return fmt.Sprintf("%d天", d)
	}
	return fmt.Sprintf("%d天%d小时", d, h)
}
