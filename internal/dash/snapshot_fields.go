package dash

// FirstFrameState 是五项真行验收的 first_frame 字段：relay 首帧状态上报
// 是否被观测到。observed=relay 状态文件新鲜且已上报；no_data=未观测/
// 过期（UNKNOWN，不伪造帧）。Agents 为各 group 在线 agent 合计。
type FirstFrameState struct {
	Status  string `json:"status"` // observed | no_data
	Updated int64  `json:"updated,omitempty"`
	Agents  int    `json:"agents,omitempty"`
}

func firstFrameState(relay *RelayState) *FirstFrameState {
	if relay == nil || !relay.Observed || relay.Stale {
		return &FirstFrameState{Status: "no_data"}
	}
	agents := 0
	for _, g := range relay.Groups {
		agents += g.Agents
	}
	return &FirstFrameState{Status: "observed", Updated: relay.Updated, Agents: agents}
}
