package router

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/sched"
)

// TestReloadSwapsConfig：Reload 换掉 cfg 并清空健康缓存。
func TestReloadSwapsConfig(t *testing.T) {
	srv := fakeHealth(t, map[string]any{"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 0, "max_sessions": 4, "session": true})
	path := filepath.Join(t.TempDir(), "backends.json")
	write := func(name string) {
		raw := `{"health_ttl_s":30,"backends":[{"name":"` + name + `","url":"` + srv.URL +
			`","priority":10,"session":true,"exec":true}]}`
		if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("a")
	rt, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := rt.Candidates(context.Background(), true); len(got) != 1 || got[0].Name != "a" {
		t.Fatalf("初始候选不对：%+v", got)
	}
	if _, ok := rt.Cached("a"); !ok {
		t.Fatal("探测成功后应有健康缓存")
	}
	write("b")
	if err := rt.Reload(path); err != nil {
		t.Fatal(err)
	}
	if rt.Config().Backends[0].Name != "b" {
		t.Fatalf("Reload 后 cfg 未换：%+v", rt.Config().Backends)
	}
	if _, ok := rt.Cached("a"); ok {
		t.Fatal("Reload 后健康缓存应清空")
	}
	if got := rt.Candidates(context.Background(), true); len(got) != 1 || got[0].Name != "b" {
		t.Fatalf("Reload 后候选不对：%+v", got)
	}
	// 坏文件 Reload 应失败且保持原配置。
	if err := os.WriteFile(path, []byte(`{bad json`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := rt.Reload(path); err == nil {
		t.Fatal("坏文件 Reload 应报错")
	}
	if rt.Config().Backends[0].Name != "b" {
		t.Fatal("Reload 失败后应保持原配置")
	}
}

// TestCandidatesOrderBeatsScore：priority+Order 下顺序优先于负载打分。
func TestCandidatesOrderBeatsScore(t *testing.T) {
	agent := fakeHealth(t, map[string]any{"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 0, "max_sessions": 6, "session": true,
		"load1": 1.8, "cpu": 2, "mem_total_mb": 8000, "mem_avail_mb": 5000})
	beta := fakeHealth(t, map[string]any{"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 0, "max_sessions": 6, "session": true,
		"load1": 0.1, "cpu": 2, "mem_total_mb": 8000, "mem_avail_mb": 1000})
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "agent", "url": agent.URL, "priority": 100, "session": true, "exec": true},
			{"name": "beta", "url": beta.URL, "priority": 50, "session": true, "exec": true},
		},
		"health_ttl_s": 30,
	})
	ctx := context.Background()
	// 无 Order + EstMB>0：打分优先，余量大的 agent 第一。
	if got := names(rt.CandidatesFor(ctx, Request{NeedSession: true, EstMB: 200})); strings.Join(got, ",") != "agent,beta" {
		t.Fatalf("无 Order 时打分顺序不对：%v", got)
	}
	// Order 指定 beta 优先：即使打分更低也要排第一（修复 priority 在
	// EstMB>0 时失效的问题）。
	rp := sched.RoutingPolicy{Mode: sched.RoutingModePriority, Order: []string{"beta", "agent"}}
	if got := names(rt.CandidatesFor(ctx, Request{NeedSession: true, EstMB: 200, Routing: &rp})); strings.Join(got, ",") != "beta,agent" {
		t.Fatalf("Order 顺序不对：%v", got)
	}
	// EstMB==0 + 无 Order：纯 priority 序。
	if got := names(rt.CandidatesFor(ctx, Request{NeedSession: true})); strings.Join(got, ",") != "agent,beta" {
		t.Fatalf("EstMB=0 时应为纯 priority 序：%v", got)
	}
}

// TestCandidatesBalanceMetrics：balance 三种口径 + local 默认不参与。
func TestCandidatesBalanceMetrics(t *testing.T) {
	agent := fakeHealth(t, map[string]any{"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 5, "max_sessions": 6, "session": true,
		"load1": 0.1, "cpu": 2, "mem_total_mb": 8000, "mem_avail_mb": 5000})
	beta := fakeHealth(t, map[string]any{"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 0, "max_sessions": 6, "session": true,
		"load1": 1.8, "cpu": 2, "mem_total_mb": 8000, "mem_avail_mb": 1000})
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "agent", "url": agent.URL, "priority": 100, "session": true, "exec": true},
			{"name": "beta", "url": beta.URL, "priority": 50, "session": true, "exec": true},
			{"name": "local", "local": true, "priority": 0, "session": true, "exec": true},
		},
		"health_ttl_s": 30,
	})
	ctx := context.Background()
	// sessions 口径：beta 最空。
	rp := sched.RoutingPolicy{Mode: sched.RoutingModeBalance, BalanceMetric: sched.BalanceMetricSessions}
	got := names(rt.CandidatesFor(ctx, Request{NeedSession: true, Routing: &rp}))
	if len(got) != 2 || got[0] != "beta" {
		t.Fatalf("sessions 口径不对：%v", got)
	}
	// load 口径：agent 最闲。
	rp.BalanceMetric = sched.BalanceMetricLoad
	got = names(rt.CandidatesFor(ctx, Request{NeedSession: true, Routing: &rp}))
	if len(got) != 2 || got[0] != "agent" {
		t.Fatalf("load 口径不对：%v", got)
	}
	// score 口径：agent 余量大。
	rp.BalanceMetric = sched.BalanceMetricScore
	got = names(rt.CandidatesFor(ctx, Request{NeedSession: true, EstMB: 200, Routing: &rp}))
	if len(got) != 2 || got[0] != "agent" {
		t.Fatalf("score 口径不对：%v", got)
	}
	// local 默认不参与均衡；IncludeLocal=true 才出现。
	for _, g := range got {
		if g == "local" {
			t.Fatalf("balance 默认不应包含 local：%v", got)
		}
	}
	include := true
	rp.IncludeLocal = &include
	got = names(rt.CandidatesFor(ctx, Request{NeedSession: true, Routing: &rp}))
	found := false
	for _, g := range got {
		if g == "local" {
			found = true
		}
	}
	if !found {
		t.Fatalf("IncludeLocal=true 时 local 应参与均衡：%v", got)
	}
}

// TestFailureCooldown：连续失败达阈值后冷却期内跳过探测、到期恢复。
func TestFailureCooldown(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.Error(w, "down", http.StatusServiceUnavailable)
	}))
	t.Cleanup(srv.Close)
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "flaky", "url": srv.URL, "priority": 10, "session": true, "exec": true},
		},
		"health_ttl_s": 30, "failure_threshold": 2, "failure_cooldown_s": 1,
	})
	ctx := context.Background()
	rt.Candidates(ctx, true) // 第 1 次失败
	rt.Candidates(ctx, true) // 第 2 次失败 → 进入冷却
	rt.Candidates(ctx, true) // 冷却期内应跳过探测
	if hits.Load() != 2 {
		t.Fatalf("冷却期内应跳过探测，hits=%d", hits.Load())
	}
	time.Sleep(1100 * time.Millisecond)
	rt.Candidates(ctx, true) // 冷却到期，重新探测
	if hits.Load() != 3 {
		t.Fatalf("冷却到期后应恢复探测，hits=%d", hits.Load())
	}
	// 成功一次即清零：换成健康的后端后不应再冷却。
	healthy := fakeHealth(t, map[string]any{"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 0, "max_sessions": 4, "session": true})
	rt2 := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "ok", "url": healthy.URL, "priority": 10, "session": true, "exec": true},
		},
		"health_ttl_s": 30, "failure_threshold": 2, "failure_cooldown_s": 300,
	})
	if got := rt2.Candidates(ctx, true); len(got) != 1 {
		t.Fatalf("健康后端应被选中：%+v", got)
	}
}

// TestBalanceDoesNotBypassLoadGate：负载门是硬门槛，balance 打分不能绕过它。
// 2026-11-24 实测：Colab 内存/槽位都够，只因 Load1 越过 CPU×max_load_per_cpu
// 就被拒收；sessions 口径下最空的后端也不例外。
func TestBalanceDoesNotBypassLoadGate(t *testing.T) {
	hot := fakeHealth(t, map[string]any{"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 0, "max_sessions": 6, "session": true,
		"load1": 3.0, "cpu": 2, "mem_total_mb": 8000, "mem_avail_mb": 9000})
	cool := fakeHealth(t, map[string]any{"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 5, "max_sessions": 6, "session": true,
		"load1": 0.1, "cpu": 2, "mem_total_mb": 8000, "mem_avail_mb": 1000})
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "hot", "url": hot.URL, "priority": 100, "session": true, "exec": true},
			{"name": "cool", "url": cool.URL, "priority": 50, "session": true, "exec": true},
		},
		"health_ttl_s": 30, // max_load_per_cpu 缺省 1.0：2 核后端线是 Load1 > 2.0
	})
	ctx := context.Background()
	rp := sched.RoutingPolicy{Mode: sched.RoutingModeBalance, BalanceMetric: sched.BalanceMetricSessions}
	got := names(rt.CandidatesFor(ctx, Request{NeedSession: true, EstMB: 200, Routing: &rp}))
	if strings.Join(got, ",") != "cool" {
		t.Fatalf("负载越线的 hot 即使会话最空也应被排除，得到 %v", got)
	}
}
