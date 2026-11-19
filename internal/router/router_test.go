package router

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// fakeHealth 起一个只回答 /v1/health 的假执行端。
func fakeHealth(t *testing.T, fields map[string]any) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/health" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(fields)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func loadRouter(t *testing.T, cfg map[string]any) *Router {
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

// 会话满但任务空闲时：会话请求必须被排除，一次性 exec 仍可用。
// 旧逻辑两者共用 active/max_jobs，会把空闲任务槽一起判死。
func TestSessionCapacityIsSeparateFromJobs(t *testing.T) {
	srv := fakeHealth(t, map[string]any{
		"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 4, "max_sessions": 4, "session": true,
	})
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{{
			"name": "b", "url": srv.URL, "priority": 10,
			"session": true, "exec": true, "max_concurrent": 4,
		}},
		"health_ttl_s": 30,
	})
	ctx := context.Background()

	if got := rt.Candidates(ctx, true); len(got) != 0 {
		t.Fatalf("会话已饱和仍被选中: %+v", got)
	}
	if got := rt.Candidates(ctx, false); len(got) != 1 {
		t.Fatalf("任务槽空闲却没被选中: %+v", got)
	}
}

// 会话空闲时应重新可选（回归：饱和重探必须用会话口径）。
func TestSessionAvailableWhenUnderCap(t *testing.T) {
	srv := fakeHealth(t, map[string]any{
		"ok": true, "active": 0, "max_jobs": 4,
		"sessions": 1, "max_sessions": 4, "session": true,
	})
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{{
			"name": "b", "url": srv.URL, "priority": 10,
			"session": true, "exec": true,
		}},
	})
	if got := rt.Candidates(context.Background(), true); len(got) != 1 {
		t.Fatalf("未满的会话后端被排除: %+v", got)
	}
}

// 旧版执行端不报 sessions/max_sessions，行为必须与升级前一致。
func TestLegacyBackendFallsBackToJobCapacity(t *testing.T) {
	srv := fakeHealth(t, map[string]any{
		"ok": true, "active": 4, "max_jobs": 4, "session": true,
	})
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{{
			"name": "old", "url": srv.URL, "priority": 10,
			"session": true, "exec": true,
		}},
	})
	ctx := context.Background()
	if got := rt.Candidates(ctx, true); len(got) != 0 {
		t.Fatalf("旧后端饱和仍被选中: %+v", got)
	}
	if _, _, err := rt.Pick(ctx, false); err == nil {
		t.Fatal("旧后端饱和时 Pick 应报错")
	}
}

// 还有容量时必须选中（防止上面的过滤把好后端也挡掉）。
func TestPickReturnsHealthyBackend(t *testing.T) {
	srv := fakeHealth(t, map[string]any{
		"ok": true, "active": 0, "max_jobs": 2, "sessions": 0, "max_sessions": 2,
	})
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{{
			"name": "b", "url": srv.URL, "priority": 10, "session": true, "exec": true,
		}},
	})
	b, _, err := rt.Pick(context.Background(), true)
	if err != nil {
		t.Fatalf("Pick 失败: %v", err)
	}
	if b.Name != "b" {
		t.Fatalf("选错后端: %s", b.Name)
	}
	if b.URL != srv.URL {
		t.Fatalf("后端 URL 丢失: %s", b.URL)
	}
}
