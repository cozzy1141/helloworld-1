package lanelledger

import "testing"

// SPAWN-CLASS-20261224: failure_class 17 类词表（patch-spec §3）+ 单点信号映射。
// fail-first: 实现前本文件应编译失败/断言红（词表与映射函数不存在）。

func TestSpawnFailureClassVocabulary(t *testing.T) {
	want := []string{
		"empty_backend", "saturated_cap", "cooldown_wait", "lease_expiring",
		"resident_unhealthy", "mcp_tunnel_failed", "checkout_not_ready",
		"capability_unavailable", "cred_injection_missing", "supply_exhausted",
		"queue_exhausted", "spawn_no_external", "delayed_landing",
		"model_rate_limited", "model_auth_failed", "task_error", "unknown",
	}
	if len(SpawnFailureClasses) != len(want) {
		t.Fatalf("vocabulary size = %d, want %d (%v)", len(SpawnFailureClasses), len(want), SpawnFailureClasses)
	}
	seen := map[string]bool{}
	for _, c := range SpawnFailureClasses {
		if seen[c] {
			t.Fatalf("duplicate class %q", c)
		}
		seen[c] = true
		if !IsSpawnFailureClass(c) {
			t.Fatalf("IsSpawnFailureClass(%q) = false", c)
		}
	}
	for _, c := range want {
		if !seen[c] {
			t.Fatalf("vocabulary missing %q", c)
		}
	}
	if IsSpawnFailureClass("migration_exhausted") || IsSpawnFailureClass("") {
		t.Fatal("non-vocabulary class reported as spawn failure class")
	}
}

func TestClassifySpawnSignal(t *testing.T) {
	cases := []struct{ signal, want string }{
		{"relay 503: no executor registered", "empty_backend"},
		{"backend 空载", "empty_backend"},
		{"saturated 2/2 sessions", "saturated_cap"},
		{"failure cooldown until 17:40", "cooldown_wait"},
		{"lease expiring in 3m", "lease_expiring"},
		{"resident unhealthy: register expired", "resident_unhealthy"},
		{"mcp_tunnel_unavailable: tunnel prepare failed", "mcp_tunnel_failed"},
		{"checkout_not_ready: workdir missing .git", "checkout_not_ready"},
		{"git ls-remote exit 128", "checkout_not_ready"},
		{"capability token file missing", "capability_unavailable"},
		{"insteadOf rewrite not injected", "cred_injection_missing"},
		{"supply_exhausted: all candidates unavailable", "supply_exhausted"},
		{"dispatch_queue_exhausted", "queue_exhausted"},
		{"spawn_no_external after 600s", "spawn_no_external"},
		{"NOEXT suspect resolved", "spawn_no_external"},
		{"delayed_landing after 240s", "delayed_landing"},
		{"model 429 rate limited", "model_rate_limited"},
		{"model auth failed: invalid api key", "model_auth_failed"},
		{"task_error: tests failed", "task_error"},
		// exact class names classify to themselves
		{"empty_backend", "empty_backend"},
		{"supply-exhausted", "supply_exhausted"},
		// unknown is explicit, never empty
		{"some brand new signal xyz", "unknown"},
		{"", "unknown"},
	}
	for _, c := range cases {
		if got := ClassifySpawnSignal(c.signal); got != c.want {
			t.Errorf("ClassifySpawnSignal(%q) = %q, want %q", c.signal, got, c.want)
		}
	}
}

func TestNormalizeFailureClassSpawnVocabulary(t *testing.T) {
	// 17 类（含连字符写法）经归一化入口原样/规范化保留
	for _, c := range SpawnFailureClasses {
		if got := normalizeFailureClass(c); got != c {
			t.Errorf("normalizeFailureClass(%q) = %q", c, got)
		}
	}
	if got := normalizeFailureClass("Empty-Backend"); got != "empty_backend" {
		t.Errorf("normalize hyphen/case = %q", got)
	}
	// 信号文本经归一化入口落到分型
	if got := normalizeFailureClass("saturated 6/6 sessions"); got != "saturated_cap" {
		t.Errorf("normalize signal saturated = %q", got)
	}
	if got := normalizeFailureClass("relay 503 空载"); got != "empty_backend" {
		t.Errorf("normalize signal 503 = %q", got)
	}
	// 存量行为不改：粗分类、空、未知旧码透传（migration_exhausted 有存量依赖）
	if got := normalizeFailureClass(""); got != "" {
		t.Errorf("normalize empty = %q, want empty", got)
	}
	if got := normalizeFailureClass("任务过大"); got != "task_too_large" {
		t.Errorf("normalize legacy alias = %q", got)
	}
	if got := normalizeFailureClass("migration_exhausted"); got != "migration_exhausted" {
		t.Errorf("normalize legacy code = %q, want passthrough", got)
	}
}

func TestSpawnFailureClassAttemptLimit(t *testing.T) {
	// 规格 §3：infra/外部/配置类不计 attempt 上限，只有任务类计。
	for _, c := range SpawnFailureClasses {
		want := c == "task_error"
		if got := CountsTowardAttemptLimit(c); got != want {
			t.Errorf("CountsTowardAttemptLimit(%q) = %v, want %v", c, got, want)
		}
	}
}
