package router

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/sched"
)

// 单池切流真路径冒烟：常驻+kaggle+colab×2 混合夹具，dynamic_pools=[colab]
// 时只有 colab 池内按动态打分重排（强者压过固定 order 里的弱者），
// kaggle/unicom 位置不变；decision log 有 DYN-APPLIED+DYN-ROUTE 真行；
// env=0 逃生切回固定序。
func TestCandidatesForSinglePoolCutover(t *testing.T) {
	now := time.Now().Unix()
	health := func(kind string, memAvail int64, load float64, sessions int, leaseExp int64) map[string]any {
		return map[string]any{"ok": true, "active": 0, "max_jobs": 8,
			"sessions": sessions, "max_sessions": 8, "session": true,
			"load1": load, "cpu": 4, "mem_total_mb": 16384, "mem_avail_mb": memAvail,
			"runtime_kind": kind, "lease_expires_at": leaseExp, "uptime_s": 7200, "os": "linux"}
	}
	kaggle := fakeHealth(t, health("kaggle", 8192, 0.2, 1, now+20000))
	weak := fakeHealth(t, health("colab", 1024, 3.5, 7, now+300))
	unicom := fakeHealth(t, health("resident", 8192, 0.2, 1, 0))
	strong := fakeHealth(t, health("colab", 12288, 0.1, 0, now+20000))
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "kaggle-a", "url": kaggle.URL, "kind": "kaggle", "priority": 40, "session": true, "exec": true},
			{"name": "colab-weak", "url": weak.URL, "kind": "colab", "priority": 30, "session": true, "exec": true},
			{"name": "unicom", "url": unicom.URL, "kind": "resident", "priority": 20, "session": true, "exec": true},
			{"name": "colab-strong", "url": strong.URL, "kind": "colab", "priority": 10, "session": true, "exec": true},
		},
		"health_ttl_s": 30,
	})
	var logs []string
	prev := Logf
	Logf = func(f string, a ...any) { logs = append(logs, fmt.Sprintf(f, a...)) }
	t.Cleanup(func() { Logf = prev })

	rp := sched.RoutingPolicy{Mode: sched.RoutingModePriority,
		Order:        []string{"kaggle-a", "colab-weak", "unicom", "colab-strong"},
		DynamicPools: []string{"colab"}}
	t.Setenv("BRIDGE_ROUTING_DYNAMIC", "")
	got := names(rt.CandidatesFor(context.Background(), Request{NeedSession: true, Routing: &rp}))
	if strings.Join(got, ",") != "kaggle-a,colab-strong,unicom,colab-weak" {
		t.Fatalf("单池 applied 序不对：%v", got)
	}
	joined := strings.Join(logs, "\n")
	if !strings.Contains(joined, "DYN-APPLIED pools=[colab] selected=kaggle-a") ||
		!strings.Contains(joined, "DYN-ROUTE candidate=colab-strong") {
		t.Fatalf("缺 decision log 真行：\n%s", joined)
	}
	t.Logf("SMOKE single-pool candidates=%v", got)
	for _, l := range logs {
		t.Log(l)
	}

	t.Setenv("BRIDGE_ROUTING_DYNAMIC", "0")
	got = names(rt.CandidatesFor(context.Background(), Request{NeedSession: true, Routing: &rp}))
	if strings.Join(got, ",") != "kaggle-a,colab-weak,unicom,colab-strong" {
		t.Fatalf("逃生 env=0 应切回固定 order：%v", got)
	}
	t.Logf("SMOKE escape candidates=%v", got)
}
