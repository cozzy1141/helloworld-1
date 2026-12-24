package client

// 流量去重 fail-first：client 给请求打 X-Bridge-Stream-Kind 标签供 relay 分账；
// 显式 kind（session-sync/push）关 keep-alive，保证一流一类、归因精确。

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

func TestStreamKindHeaderAndClose(t *testing.T) {
	var mu sync.Mutex
	var seen []struct {
		path, kind string
		close      bool
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, struct {
			path, kind string
			close      bool
		}{r.URL.Path, r.Header.Get("X-Bridge-Stream-Kind"), r.Close})
		mu.Unlock()
		w.Header().Set("X-Bridge-File", "1")
		_, _ = w.Write([]byte("ok\n"))
	}))
	defer srv.Close()
	c := New(Backend{Name: "t", URL: srv.URL, Token: "tok"})

	ctx := WithStreamKind(context.Background(), "session-sync")
	if _, _, err := c.GetFileFrom(ctx, "/r/sid.jsonl", 0); err != nil {
		t.Fatalf("GetFileFrom: %v", err)
	}
	if _, err := c.Exec(context.Background(), ExecReq{Argv: []string{"true"}}, nil); err != nil {
		t.Fatalf("Exec: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(seen) != 2 {
		t.Fatalf("seen=%+v", seen)
	}
	if seen[0].kind != "session-sync" || !seen[0].close {
		t.Fatalf("显式 kind 应打标+关 keep-alive: %+v", seen[0])
	}
	if seen[1].kind != "exec" {
		t.Fatalf("Exec 默认 kind=exec: %+v", seen[1])
	}
}
