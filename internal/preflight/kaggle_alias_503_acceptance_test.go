package preflight

// Kaggle 别名去重 + 503 空载快速换候选 独立 fail-first 验收（C 路，2026-12-24）。
// 规格：hidden_files/pool31-20261224/B-kaggle-alias-503.md §3。
// 本文件只写验收，不实现功能；A/B 两路实现不得改本文件。
// 未修树预期红。断言只用既有公开面：Choose 的 Plan.Rejected/
// RejectedText/DecisionLine（拒绝段口径）、Wait 的快速终局语义。
// 期望新语义（规格 §2.2）：空载拒绝段带 failure_class=empty_backend
// 与 waited_ms；全候选空载时 Wait 快速显形 supply_exhausted，
// 不烧满排队 timeout（旧形态 queue_exhausted 600s）。

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/client"
)

func kaggleAccBackends(t *testing.T, rows []map[string]any) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "backends.json")
	raw, err := json.Marshal(map[string]any{
		"backends": rows, "health_ttl_s": 1,
		"health_debounce": 1, "health_debounce_interval_ms": 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func kaggleAccEntry(name, url string, priority int) map[string]any {
	return map[string]any{
		"name": name, "url": url, "kind": "kaggle", "priority": priority,
		"session": true, "exec": true, "max_concurrent": 2,
	}
}

// kaggleAccEmpty503 复刻 relay 空载：503 且无 body。
func kaggleAccEmpty503(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func kaggleAccSaturated(t *testing.T) *httptest.Server {
	t.Helper()
	return healthServer(t, client.Health{
		OK: true, Session: true, Sessions: 2, MaxSessions: 2,
		Active: 0, MaxJobs: 4, RuntimeKind: "kaggle",
	})
}

// ① 别名 fixture 7 条目/5 端点全饱和：decision 拒绝段每端点至多一段，
// 总段数 = 端点数 5（旧形态同端点别名重复段，trace=47365a04 七段）。
func TestKaggleAliasAcceptance_RejectionSegmentsPerEndpoint(t *testing.T) {
	e18 := kaggleAccSaturated(t)
	e20 := kaggleAccSaturated(t)
	e21 := kaggleAccSaturated(t)
	e22 := kaggleAccSaturated(t)
	e23 := kaggleAccSaturated(t)
	rt := loadRouter(t, kaggleAccBackends(t, []map[string]any{
		kaggleAccEntry("kaggle-probe", e18.URL, 70),
		kaggleAccEntry("kaggle", e20.URL, 60),
		kaggleAccEntry("kaggle-balsercamps", e18.URL, 50),
		kaggleAccEntry("kaggle-balsercamps-2", e20.URL, 40),
		kaggleAccEntry("kaggle-balsercamps-3", e21.URL, 30),
		kaggleAccEntry("kaggle-balsercamps-4", e22.URL, 20),
		kaggleAccEntry("kaggle-balsercamps-5", e23.URL, 10),
	}))
	mgr := testManager(t, nil, "", "")

	plan, err := Choose(context.Background(), rt, mgr, Options{NeedSession: true, Agent: "pi"})
	if err != nil {
		t.Fatal(err)
	}
	if plan.OK() {
		t.Fatalf("全饱和不应选中目标: %s", plan.Target.Backend.Name)
	}
	if len(plan.Rejected) != 5 {
		t.Errorf("拒绝段数 = %d，期望按端点计 5（每端点 ≤1）；rejected=%s",
			len(plan.Rejected), plan.RejectedText())
	}
	// 同端点两别名不得同时出现在拒绝段里。
	for _, pair := range [][2]string{
		{"kaggle-probe", "kaggle-balsercamps"},
		{"kaggle", "kaggle-balsercamps-2"},
	} {
		_, hasA := plan.Rejected[pair[0]]
		_, hasB := plan.Rejected[pair[1]]
		if hasA && hasB {
			t.Errorf("同端点别名 %s 与 %s 同时出现拒绝段（重复计数）；rejected=%s",
				pair[0], pair[1], plan.RejectedText())
		}
	}
	if line := plan.DecisionLine("kaggle-acc"); strings.Count(line, "saturated") > 5 {
		t.Errorf("decision 行 saturated 段 >5（别名重复）: %s", line)
	}
}

// ② [空载, ready]：Choose 跳过空载落 ready（<30s），空载拒绝段带
// empty_backend 分类与 waited_ms，不再是笼统 backend_unhealthy/cooldown。
func TestKaggle503Acceptance_ChooseEmptyThenReady(t *testing.T) {
	empty := kaggleAccEmpty503(t)
	ready := healthServer(t, client.Health{
		OK: true, Session: true, Sessions: 0, MaxSessions: 2,
		Active: 0, MaxJobs: 4, RuntimeKind: "kaggle", RuntimeID: "lease-ready",
		LeaseStatus: "active", LeaseExpiresAt: time.Now().Add(2 * time.Hour).Unix(),
	})
	rt := loadRouter(t, kaggleAccBackends(t, []map[string]any{
		kaggleAccEntry("kaggle-balsercamps-3", empty.URL, 100),
		kaggleAccEntry("kaggle-balsercamps", ready.URL, 10),
	}))
	// ready 端点带活租约（否则 lease unknown 与本验收无关地挡住落点）。
	mgr := testManager(t, map[string]any{"backend": "kaggle-balsercamps", "id": "lease-ready",
		"status": "active", "expires_at": time.Now().Add(2 * time.Hour).Unix()}, "", "")

	start := time.Now()
	plan, err := Choose(context.Background(), rt, mgr, Options{NeedSession: true, Agent: "pi"})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatal(err)
	}
	if !plan.OK() || plan.Target.Backend.Name != "kaggle-balsercamps" {
		t.Fatalf("应跳过空载落 ready，得到 ok=%v target=%q rejected=%s",
			plan.OK(), plan.Target.Backend.Name, plan.RejectedText())
	}
	if elapsed >= 30*time.Second {
		t.Errorf("Choose 耗时 %v，期望 <30s", elapsed)
	}
	reason := plan.Rejected["kaggle-balsercamps-3"]
	if !strings.Contains(reason, "empty_backend") {
		t.Errorf("空载拒绝段未带 empty_backend 分类: %q（rejected=%s）", reason, plan.RejectedText())
	}
	if !strings.Contains(reason, "waited_ms=") {
		t.Errorf("空载拒绝段未带 waited_ms: %q", reason)
	}
	if strings.Contains(reason, "cooldown") {
		t.Errorf("空载不应进 failure cooldown 语义: %q", reason)
	}
}

// ② 全候选 503 空载：Wait 必须快速显形 supply_exhausted（规格 <30s；
// fixture 用 8s timeout 缩放，断言 <5s 且不烧满 timeout），
// 候选拒绝段 class 全 empty_backend。旧形态烧满 timeout 才终局
// （现网 600s queue_exhausted 的同型缩小版）。
func TestKaggle503Acceptance_AllEmptySupplyExhaustedFast(t *testing.T) {
	e21 := kaggleAccEmpty503(t)
	e22 := kaggleAccEmpty503(t)
	e23 := kaggleAccEmpty503(t)
	rt := loadRouter(t, kaggleAccBackends(t, []map[string]any{
		kaggleAccEntry("kaggle-balsercamps-3", e21.URL, 30),
		kaggleAccEntry("kaggle-balsercamps-4", e22.URL, 20),
		kaggleAccEntry("kaggle-balsercamps-5", e23.URL, 10),
	}))
	mgr := testManager(t, nil, "", "")

	start := time.Now()
	plan, err := Wait(context.Background(), rt, mgr,
		Options{NeedSession: true, Agent: "pi"}, 8*time.Second, 200*time.Millisecond)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatal(err)
	}
	if plan.OK() {
		t.Fatalf("全空载不应选中目标: %s", plan.Target.Backend.Name)
	}
	if elapsed >= 5*time.Second {
		t.Errorf("全空载终局耗时 %v，期望快速显形（fixture 缩放 <5s，规格 <30s 对照旧 600s）", elapsed)
	}
	if plan.TimedOut {
		t.Errorf("全空载不应烧满排队 timeout 终局（TimedOut=true，waited=%v）", plan.Waited)
	}
	text := plan.RejectedText() + " " + plan.DecisionLine("kaggle-acc")
	if !strings.Contains(text, "supply_exhausted") {
		t.Errorf("全空载终局未显形 supply_exhausted: rejected=%s", plan.RejectedText())
	}
	for name, reason := range plan.Rejected {
		if !strings.Contains(reason, "empty_backend") {
			t.Errorf("候选 %s 拒绝段 class 非 empty_backend: %q", name, reason)
		}
	}
}
