package router

import (
	"context"
	"testing"
)

// unicom 真机 canary PASS 之前不得进入候选集：canary="pending"/"fail" 一律
// 排除；canary="pass" 或旧配置未登记（""）才放行。这是候选准入，不是打分。
func TestUnicomCanaryGateBeforeCandidate(t *testing.T) {
	unicomSrv := fakeHealth(t, map[string]any{
		"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 0, "max_sessions": 4, "session": true,
	})
	colabSrv := fakeHealth(t, map[string]any{
		"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 0, "max_sessions": 4, "session": true,
		"runtime_kind": "colab", "runtime_id": "colab-fixture",
	})
	cfg := func(canary string) map[string]any {
		return map[string]any{
			"backends": []map[string]any{
				{"name": "unicom", "url": unicomSrv.URL, "priority": 3,
					"session": true, "exec": true, "canary": canary},
				{"name": "colab", "url": colabSrv.URL, "priority": 1, "kind": "colab",
					"session": true, "exec": true},
			},
			"health_ttl_s": 30,
		}
	}
	ctx := context.Background()

	for _, canary := range []string{"pending", "fail"} {
		rt := loadRouter(t, cfg(canary))
		got := names(rt.Candidates(ctx, true))
		if containsName(got, "unicom") {
			t.Fatalf("canary=%q 时 unicom 不得入候选，实际 %v", canary, got)
		}
		t.Logf("RED/ON canary=%q candidates=%v（unicom 已排除）", canary, got)
	}
	for _, canary := range []string{"pass", ""} {
		rt := loadRouter(t, cfg(canary))
		got := names(rt.Candidates(ctx, true))
		if !containsName(got, "unicom") {
			t.Fatalf("canary=%q 时 unicom 应入候选，实际 %v", canary, got)
		}
		t.Logf("GREEN/ON canary=%q candidates=%v", canary, got)
	}
}

func containsName(names []string, want string) bool {
	for _, n := range names {
		if n == want {
			return true
		}
	}
	return false
}
