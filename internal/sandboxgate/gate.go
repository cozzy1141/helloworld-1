// Package sandboxgate 是沙箱 harness 同源校验 + capability 扩权再问的
// 单一判定点（reuse-6 重落：f4e0296 合入后曾从 main 丢失）。
package sandboxgate

import "slices"

// Check: harness 非同源一律 DENY_SOURCE；requested 超出 declared 且
// 未批准扩权返回 REASK_ESCALATION:<首个超限 cap>；否则 ALLOW。
func Check(harnessSrc string, declared, requested []string, approved bool) string {
	if harnessSrc != "same-source" {
		return "DENY_SOURCE"
	}
	for _, c := range requested {
		if !slices.Contains(declared, c) && !approved {
			return "REASK_ESCALATION:" + c
		}
	}
	return "ALLOW"
}
