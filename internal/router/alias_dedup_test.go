package router

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
)

// Kaggle 别名去重 fail-first fixture：复刻现网 backends.json 形态
// 7 个 kaggle 条目只指 5 个端点，19018/19020 各一对别名。
// 修复前：候选枚举/All 行数=7，同一端点饱和拒绝段重复出现。
// 修复后：按 endpoint(host:port) 折叠为 5，加载告警行列出被折叠别名。
func kaggleAliasFixture(t *testing.T) (*Router, []string) {
	t.Helper()
	// 5 个端点全部饱和 2/2，模拟 decision log 拒绝段场景。
	var urls []string
	for i := 0; i < 5; i++ {
		srv := fakeHealth(t, map[string]any{
			"ok": true, "active": 2, "max_jobs": 2,
			"sessions": 2, "max_sessions": 2, "session": true,
		})
		urls = append(urls, srv.URL)
	}
	entry := func(name, url string) map[string]any {
		return map[string]any{
			"name": name, "url": url, "priority": 10,
			"session": true, "exec": true, "max_concurrent": 2, "kind": "kaggle",
		}
	}
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			entry("kaggle-probe", urls[0]), // 19018 别名对
			entry("kaggle", urls[1]),       // 19020 别名对
			entry("kaggle-balsercamps-3", urls[2]),
			entry("kaggle-balsercamps-4", urls[3]),
			entry("kaggle-balsercamps-5", urls[4]),
			entry("kaggle-balsercamps", urls[0]),   // 19018 别名对
			entry("kaggle-balsercamps-2", urls[1]), // 19020 别名对
		},
		"health_ttl_s": 30,
	})
	return rt, urls
}

func TestBackendAliasDedupByEndpoint(t *testing.T) {
	rt, _ := kaggleAliasFixture(t)
	if got := rt.ordered(); len(got) != 5 {
		names := make([]string, 0, len(got))
		for _, b := range got {
			names = append(names, b.Name)
		}
		t.Fatalf("候选枚举应按端点折叠为 5，got %d: %v", len(got), names)
	}
	// All 行 = preflight/decision log 拒绝段来源：每端点至多一段。
	rows := rt.All(context.Background())
	if len(rows) != 5 {
		t.Fatalf("All 行数应为端点数 5，got %d", len(rows))
	}
	perURL := map[string]int{}
	for _, r := range rows {
		perURL[r.Backend.URL]++
		if perURL[r.Backend.URL] > 1 {
			t.Fatalf("端点 %s 出现重复行（拒绝段重复计数）", r.Backend.URL)
		}
	}
	// 饱和排队候选同样按端点计：5 而非 7。
	if got := rt.QueuedCandidates(context.Background(), true); len(got) != 5 {
		t.Fatalf("QueuedCandidates 应为 5，got %d", len(got))
	}
}

func TestBackendAliasFoldWarningLog(t *testing.T) {
	var mu sync.Mutex
	var lines []string
	old := Logf
	Logf = func(format string, a ...any) {
		mu.Lock()
		defer mu.Unlock()
		lines = append(lines, fmt.Sprintf(format, a...))
	}
	defer func() { Logf = old }()
	kaggleAliasFixture(t)
	joined := strings.Join(lines, "\n")
	if !strings.Contains(joined, "BACKEND-ALIAS-FOLD") {
		t.Fatalf("加载时应有机器告警行 BACKEND-ALIAS-FOLD，got: %q", joined)
	}
	for _, alias := range []string{"kaggle-probe", "kaggle-balsercamps", "kaggle", "kaggle-balsercamps-2"} {
		if !strings.Contains(joined, alias) {
			t.Fatalf("告警行应列出被折叠别名 %s，got: %q", alias, joined)
		}
	}
}

// PASS_TO_PASS：无别名配置加载/枚举不变；空 URL 本地后端不折叠。
func TestBackendNoAliasUnchanged(t *testing.T) {
	srv := fakeHealth(t, map[string]any{"ok": true, "active": 0, "max_jobs": 4, "session": true})
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "a", "url": srv.URL, "priority": 10, "session": true, "exec": true},
			{"name": "local1", "url": "", "priority": 1, "session": true, "exec": true, "local": true},
			{"name": "local2", "url": "", "priority": 1, "session": true, "exec": true, "local": true},
		},
		"health_ttl_s": 30,
	})
	if got := rt.ordered(); len(got) != 3 {
		t.Fatalf("无别名时枚举应保持 3，got %d", len(got))
	}
}

// canonical 选择与别名可查：19018 保留具名槽 kaggle-balsercamps
// （kaggle-probe 折叠），19020 保留 kaggle（-2 折叠）；按别名
// Only 钉住仍落到折叠候选。
func TestBackendAliasCanonicalAndOnlyMatch(t *testing.T) {
	rt, urls := kaggleAliasFixture(t)
	byURL := map[string]int{}
	for i, b := range rt.ordered() {
		byURL[b.URL] = i
		_ = byURL
	}
	ordered := rt.ordered()
	var c19018, c19020 = -1, -1
	for i, b := range ordered {
		if b.URL == urls[0] {
			c19018 = i
		}
		if b.URL == urls[1] {
			c19020 = i
		}
	}
	if c19018 < 0 || ordered[c19018].Name != "kaggle-balsercamps" {
		t.Fatalf("19018 canonical 应为 kaggle-balsercamps，got %+v", ordered)
	}
	if len(ordered[c19018].Aliases) != 1 || ordered[c19018].Aliases[0] != "kaggle-probe" {
		t.Fatalf("19018 aliases 应为 [kaggle-probe]，got %v", ordered[c19018].Aliases)
	}
	if c19020 < 0 || ordered[c19020].Name != "kaggle" ||
		len(ordered[c19020].Aliases) != 1 || ordered[c19020].Aliases[0] != "kaggle-balsercamps-2" {
		t.Fatalf("19020 canonical/aliases 不符，got %+v", ordered)
	}
	if !BackendMatchesName(ordered[c19018], "kaggle-probe") {
		t.Fatalf("按别名 kaggle-probe 应匹配折叠候选")
	}
	// Only 按别名钉住：饱和端点进 QueuedCandidates 且只出一段。
	got := rt.QueuedCandidatesFor(context.Background(), Request{
		NeedSession: true, Only: []string{"kaggle-probe"},
	})
	if len(got) != 1 || got[0].Name != "kaggle-balsercamps" {
		t.Fatalf("Only=kaggle-probe 应落折叠候选一段，got %+v", got)
	}
}
