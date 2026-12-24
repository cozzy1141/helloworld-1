package sched

import "strings"

// FailureClassEmptyBackend 是 relay 空载（端点无执行端注册，relay 按设计
// 回最小 503）的统一 failure_class 名（coldstart 规格 §3 分型表同名，
// 全队单点映射，禁止另造分类）。
//
// 空载是供给状态、不是候选故障：不计 spawn/模型失败率、不计 attempt
// 上限、不触发 failure cooldown。选择器应在入队前跳过空载端点立即换
// 下一候选；全候选空载快速显形 supply_exhausted，不占连接期排队预算
// （queue_exhausted 63 次、单次烧满 10m 的真杀路形态）。
const FailureClassEmptyBackend = "empty_backend"

// IsEmptyBackendReason 判定一段拒绝/失败文本是否为空载语义。
// 认三类证据：显式 failure_class 标记、relay 空载人话文案
// （client.Health 的「relay 503（后端空载）」）、裸 empty_backend 码。
// 真失败不误判：backend_busy / mcp_tunnel / 带 body 的 http 503
// （执行端在但忙/故障）都不是空载，保留 failure cooldown 语义。
func IsEmptyBackendReason(reason string) bool {
	r := strings.ToLower(strings.TrimSpace(reason))
	if r == "" {
		return false
	}
	if strings.Contains(r, "backend_busy") || strings.Contains(r, "mcp_tunnel") {
		return false
	}
	if strings.Contains(r, FailureClassEmptyBackend) {
		return true
	}
	if strings.Contains(reason, "后端空载") {
		return true
	}
	// relay 最小 503 的归一化文案；「http 503: <body>」是执行端回的
	// 真 503，不在此列。
	if strings.Contains(r, "relay 503") {
		return true
	}
	return false
}
