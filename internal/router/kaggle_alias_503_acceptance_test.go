package router

// Kaggle 别名去重 + 503 空载快速换候选 独立 fail-first 验收（C 路，2026-12-24）。
// 规格：hidden_files/pool31-20261224/B-kaggle-alias-503.md §3。
// 本文件只写验收，不实现功能；A/B 两路实现不得改本文件。
// 未修树预期：①② 红、③ 绿。断言只用既有公开面：
// Load/LoadConfig（加载折叠）、Logf（机器告警/跳过行）、
// Candidates/QueuedCandidates/All（候选与台数口径）、
// PickFor（503 跳过落 ready）、FailureSnapshot（失败计数/cooldown）。

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// kaggleAccCaptureLog 捕获 router.Logf 机器行（告警/跳过行验收面）。
func kaggleAccCaptureLog(t *testing.T) *[]string {
	t.Helper()
	var mu sync.Mutex
	lines := &[]string{}
	old := Logf
	Logf = func(format string, a ...any) {
		mu.Lock()
		defer mu.Unlock()
		*lines = append(*lines, fmt.Sprintf(format, a...))
	}
	t.Cleanup(func() { Logf = old })
	return lines
}

func kaggleAccHealthServer(t *testing.T, sessions, maxSessions int64) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/health" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok": true, "session": true, "exec": true,
			"sessions": sessions, "max_sessions": maxSessions,
			"active": 0, "max_jobs": 4,
		})
	}))
	t.Cleanup(srv.Close)
	return srv
}

// kaggleAccEmpty503 复刻 relay 空载：503 且无 body（client.Health 据此报
// "relay 503（后端空载）"）。与 backend_busy（503 带 body）严格区分。
func kaggleAccEmpty503(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func kaggleAccLoad(t *testing.T, cfg map[string]any) *Router {
	t.Helper()
	raw, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "backends.json")
	if err := os.WriteFile(p, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	rt, err := Load(p)
	if err != nil {
		t.Fatal(err)
	}
	return rt
}

func kaggleAccEntry(name, url string, priority int) map[string]any {
	return map[string]any{
		"name": name, "url": url, "kind": "kaggle", "priority": priority,
		"session": true, "exec": true, "max_concurrent": 2,
	}
}

// ① 别名 fixture：7 条目/5 端点复刻现网（19018/19020 两对别名）。
// 期望：加载折叠为 5、每端点候选/台数/排队段至多 1、
// 告警机器行列出 endpoint + 保留名 + 被折叠别名。
func TestKaggleAliasAcceptance_FoldSevenEntriesToFiveEndpoints(t *testing.T) {
	lines := kaggleAccCaptureLog(t)
	// 五个端点全部饱和 2/2（现网形态）：候选应为 0、排队段每端点一段。
	e18 := kaggleAccHealthServer(t, 2, 2)
	e20 := kaggleAccHealthServer(t, 2, 2)
	e21 := kaggleAccHealthServer(t, 2, 2)
	e22 := kaggleAccHealthServer(t, 2, 2)
	e23 := kaggleAccHealthServer(t, 2, 2)

	rt := kaggleAccLoad(t, map[string]any{
		"health_debounce": 1, "health_debounce_interval_ms": 1,
		"backends": []map[string]any{
			kaggleAccEntry("kaggle-probe", e18.URL, 70),
			kaggleAccEntry("kaggle", e20.URL, 60),
			kaggleAccEntry("kaggle-balsercamps", e18.URL, 50),
			kaggleAccEntry("kaggle-balsercamps-2", e20.URL, 40),
			kaggleAccEntry("kaggle-balsercamps-3", e21.URL, 30),
			kaggleAccEntry("kaggle-balsercamps-4", e22.URL, 20),
			kaggleAccEntry("kaggle-balsercamps-5", e23.URL, 10),
		},
	})

	loaded := rt.Config().Backends
	if len(loaded) != 5 {
		t.Errorf("加载后条目数 = %d，期望折叠为端点数 5（条目=%v）", len(loaded), names(loaded))
	}
	perEndpoint := map[string]int{}
	for _, b := range loaded {
		perEndpoint[b.URL]++
	}
	for url, n := range perEndpoint {
		if n != 1 {
			t.Errorf("端点 %s 加载后仍有 %d 条目，期望 1", url, n)
		}
	}

	ctx := context.Background()
	rows := rt.All(ctx)
	if len(rows) != 5 {
		t.Errorf("All 台数行 = %d，期望按端点计 5", len(rows))
	}
	rowPerEndpoint := map[string]int{}
	for _, row := range rows {
		rowPerEndpoint[row.Backend.URL]++
	}
	for url, n := range rowPerEndpoint {
		if n > 1 {
			t.Errorf("端点 %s 在台数行出现 %d 次，期望 ≤1", url, n)
		}
	}

	queued := rt.QueuedCandidates(ctx, true)
	queuedPerEndpoint := map[string]int{}
	for _, b := range queued {
		queuedPerEndpoint[b.URL]++
	}
	for url, n := range queuedPerEndpoint {
		if n > 1 {
			t.Errorf("端点 %s 排队/饱和段出现 %d 次，期望每端点 ≤1", url, n)
		}
	}
	if got := rt.Candidates(ctx, true); len(got) != 0 {
		t.Errorf("全饱和时 Candidates = %v，期望空", names(got))
	}

	// 告警机器行：每对别名一行，含 endpoint、两个名字与别名/折叠标记。
	joined := strings.Join(*lines, "\n")
	for _, pair := range []struct{ url, a, b string }{
		{e18.URL, "kaggle-probe", "kaggle-balsercamps"},
		{e20.URL, "kaggle", "kaggle-balsercamps-2"},
	} {
		host := strings.TrimPrefix(pair.url, "http://")
		found := false
		for _, line := range *lines {
			if strings.Contains(line, host) && strings.Contains(line, pair.a) && strings.Contains(line, pair.b) &&
				(strings.Contains(line, "alias") || strings.Contains(line, "别名") ||
					strings.Contains(line, "fold") || strings.Contains(line, "折叠") ||
					strings.Contains(line, "dedup") || strings.Contains(line, "去重")) {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("缺别名折叠告警机器行：endpoint=%s names=%s/%s；全部日志行:\n%s", host, pair.a, pair.b, joined)
		}
	}
}

// ② 503 fixture [空载, ready]：跳过空载落 ready、总耗时 <30s、
// empty_backend 机器行（endpoint/failure_class/waited_ms）、
// 空载不进失败计数、不触发 cooldown。
func TestKaggle503Acceptance_EmptySkippedToReadyNoFailureCount(t *testing.T) {
	lines := kaggleAccCaptureLog(t)
	empty := kaggleAccEmpty503(t)
	ready := kaggleAccHealthServer(t, 0, 2)

	rt := kaggleAccLoad(t, map[string]any{
		"health_debounce": 1, "health_debounce_interval_ms": 1,
		"backends": []map[string]any{
			kaggleAccEntry("kaggle-balsercamps-3", empty.URL, 100),
			kaggleAccEntry("kaggle-balsercamps", ready.URL, 10),
		},
	})

	start := time.Now()
	b, _, err := rt.PickFor(context.Background(), Request{NeedSession: true})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("PickFor 失败: %v", err)
	}
	if b.Name != "kaggle-balsercamps" {
		t.Errorf("应跳过空载落 ready，实际落 %q", b.Name)
	}
	if elapsed >= 30*time.Second {
		t.Errorf("跳过空载总耗时 %v，期望 <30s（旧形态烧 600s 排队预算）", elapsed)
	}

	joined := strings.Join(*lines, "\n")
	emptyHost := strings.TrimPrefix(empty.URL, "http://")
	found := false
	for _, line := range *lines {
		if strings.Contains(line, "empty_backend") && strings.Contains(line, "waited_ms=") &&
			(strings.Contains(line, "kaggle-balsercamps-3") || strings.Contains(line, emptyHost)) {
			found = true
			break
		}
	}
	if !found {
		t.Errorf("缺 empty_backend 跳过机器行（须含 failure_class=empty_backend 语义、waited_ms=、端点/名字）；全部日志行:\n%s", joined)
	}

	count, cooldownUntil, lastErr := rt.FailureSnapshot("kaggle-balsercamps-3")
	if count != 0 {
		t.Errorf("空载进了失败计数 count=%d（lastErr=%q），期望 0：empty_backend 不计失败率/attempt", count, lastErr)
	}
	if !cooldownUntil.IsZero() && time.Now().Before(cooldownUntil) {
		t.Errorf("空载触发了 failure cooldown until %v，期望无 cooldown", cooldownUntil)
	}

	// 再选一轮仍落 ready 且空载计数仍为 0（不滚动续等、不累积惩罚）。
	if got := rt.Candidates(context.Background(), true); len(got) != 1 || got[0].Name != "kaggle-balsercamps" {
		t.Errorf("第二轮 Candidates = %v，期望仅 ready", names(got))
	}
	if count, _, _ := rt.FailureSnapshot("kaggle-balsercamps-3"); count != 0 {
		t.Errorf("第二轮后空载失败计数 = %d，期望仍 0", count)
	}
}

// ③ PASS_TO_PASS：正常 ready 不受影响。
func TestKagglePassToPass_ReadyUnaffected(t *testing.T) {
	ready := kaggleAccHealthServer(t, 1, 6)
	rt := kaggleAccLoad(t, map[string]any{
		"health_debounce": 1, "health_debounce_interval_ms": 1,
		"backends": []map[string]any{kaggleAccEntry("kaggle-balsercamps", ready.URL, 10)},
	})
	start := time.Now()
	b, _, err := rt.PickFor(context.Background(), Request{NeedSession: true})
	if err != nil {
		t.Fatalf("ready PickFor 失败: %v", err)
	}
	if b.Name != "kaggle-balsercamps" || b.URL != ready.URL {
		t.Errorf("ready 落点 = %q %q，期望 kaggle-balsercamps %s", b.Name, b.URL, ready.URL)
	}
	if elapsed := time.Since(start); elapsed >= 30*time.Second {
		t.Errorf("ready 落点耗时 %v，期望与修复前同量级（<30s）", elapsed)
	}
}

// ③ PASS_TO_PASS：backend_busy（503 带 body 的真失败）仍进 failure
// cooldown，不被误判为空载跳过；cooldown 期内不重复探测。
func TestKagglePassToPass_BackendBusyStillCooldown(t *testing.T) {
	var hits int
	var mu sync.Mutex
	busy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits++
		mu.Unlock()
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte("backend_busy: deferred_bind server busy"))
	}))
	t.Cleanup(busy.Close)
	ready := kaggleAccHealthServer(t, 0, 2)

	rt := kaggleAccLoad(t, map[string]any{
		"health_debounce": 1, "health_debounce_interval_ms": 1,
		"failure_threshold": 1, "failure_cooldown_s": 300,
		"backends": []map[string]any{
			kaggleAccEntry("kaggle-balsercamps-3", busy.URL, 100),
			kaggleAccEntry("kaggle-balsercamps", ready.URL, 10),
		},
	})
	ctx := context.Background()
	if got := rt.Candidates(ctx, true); len(got) != 1 || got[0].Name != "kaggle-balsercamps" {
		t.Fatalf("busy 时 Candidates = %v，期望仅 ready", names(got))
	}
	count, cooldownUntil, lastErr := rt.FailureSnapshot("kaggle-balsercamps-3")
	if count < 1 {
		t.Errorf("backend_busy 未进失败计数 count=%d lastErr=%q，期望 ≥1（真失败不得按空载免计）", count, lastErr)
	}
	if cooldownUntil.IsZero() || !time.Now().Before(cooldownUntil) {
		t.Errorf("backend_busy 未进 cooldown（until=%v），期望未来时刻", cooldownUntil)
	}
	mu.Lock()
	hitsAfterFirst := hits
	mu.Unlock()
	_ = rt.Candidates(ctx, true)
	mu.Lock()
	defer mu.Unlock()
	if hits != hitsAfterFirst {
		t.Errorf("cooldown 期内仍探测 busy 端点：hits %d -> %d，期望不变", hitsAfterFirst, hits)
	}
}

// ③ PASS_TO_PASS：无别名 backends 加载结果不变（条目/顺序/优先级），
// 且不产生别名折叠告警。
func TestKagglePassToPass_NoAliasLoadUnchanged(t *testing.T) {
	lines := kaggleAccCaptureLog(t)
	a := kaggleAccHealthServer(t, 0, 2)
	b := kaggleAccHealthServer(t, 0, 2)
	c := kaggleAccHealthServer(t, 0, 2)
	rt := kaggleAccLoad(t, map[string]any{
		"backends": []map[string]any{
			kaggleAccEntry("kaggle-balsercamps", a.URL, 30),
			kaggleAccEntry("kaggle-balsercamps-2", b.URL, 20),
			kaggleAccEntry("kaggle-balsercamps-3", c.URL, 10),
		},
	})
	loaded := rt.Config().Backends
	if len(loaded) != 3 {
		t.Fatalf("无别名加载条目 = %d，期望 3 不变", len(loaded))
	}
	wantNames := []string{"kaggle-balsercamps", "kaggle-balsercamps-2", "kaggle-balsercamps-3"}
	wantURLs := []string{a.URL, b.URL, c.URL}
	wantPrio := []int{30, 20, 10}
	for i := range wantNames {
		if loaded[i].Name != wantNames[i] || loaded[i].URL != wantURLs[i] || loaded[i].Priority != wantPrio[i] {
			t.Errorf("第 %d 条加载结果变了：%+v，期望 %s %s prio=%d", i, loaded[i], wantNames[i], wantURLs[i], wantPrio[i])
		}
	}
	for _, line := range *lines {
		if strings.Contains(line, "alias") || strings.Contains(line, "别名") ||
			strings.Contains(line, "fold") || strings.Contains(line, "折叠") {
			t.Errorf("无别名时不应有折叠告警行: %s", line)
		}
	}
	if got := rt.Candidates(context.Background(), true); len(got) != 3 {
		t.Errorf("无别名 Candidates = %v，期望 3 台全在", names(got))
	}
}
