package dash

import (
	"strings"
	"testing"
)

// actions-session-relay S6 behavior/S8 presentation: 账号卡可见接力链与
// 执行机内存面; 无样本中性 UNKNOWN/样本不足, 禁 Error 红字假上限。
func TestDashActionsRelayMemoryMarkers(t *testing.T) {
	for name, want := range map[string]string{
		"执行机内存行":     "执行机内存",
		"RSS峰值行":      "session RSS 峰值",
		"parallel上限行": "parallel 上限",
		"样本不足空态":     "样本不足",
		"接力行":         "接力",
		"无接力空态":      "无接力",
		"内存字段":        "last_runner_mem_avail_mb",
		"上限字段":        "last_parallel_limit",
	} {
		if !strings.Contains(Page, want) {
			t.Errorf("%s 缺失: Page 中找不到 %q", name, want)
		}
	}
}
