package dash

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/dashcollect"
)

// E1 smoke: fixture files -> dashcollect.CollectOnce -> bridge.db ->
// shadow判定. Legacy truth: colab total=2 (1 config + 1 provider dynamic),
// online=2; 历史 kaggle 卡/文件兼容读不崩，但 shadow 只剩 colab/local
// 两池（无 kaggle 池）；local total=1
// online=1 (legacy router.healthy synthesizes OK for local backends with
// no probe; the collector mirrors that as health_source=local_synthetic,
// so local converges to match instead of staying UNKNOWN forever).
func TestE1CollectToDBShadowSmoke(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	nowS := now.Unix()
	write := func(name, body string) string {
		p := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	backends := write("backends.json", `{"backends":[
		{"name":"local-a","local":true,"session":true,"max_concurrent":2},
		{"name":"colab-a","url":"http://127.0.0.1:19001","kind":"colab","session":true,"max_concurrent":1},
		{"name":"kaggle-a","url":"http://127.0.0.1:19002","kind":"kaggle","session":true,"max_concurrent":1}
	]}`)
	providerDir := filepath.Join(dir, "provider-status")
	write("provider-status/colab.json", `{"provider":"colab","kind":"leased","updated_at":`+itoa(nowS-10)+`,"backends":[
		{"name":"colab-a","state":"healthy","health_ok":true,"sessions":{"active":1,"max":4}},
		{"name":"colab-dyn","state":"healthy","health_ok":true,"sessions":{"active":0,"max":2}}
	]}`)
	write("provider-status/kaggle.json", `{"provider":"kaggle","kind":"leased","updated_at":`+itoa(nowS-10)+`,"backends":[
		{"name":"kaggle-a","state":"offline","health_ok":false}
	]}`)
	sessions := write("sessions.jsonl", strings.Join([]string{
		`{"ts":` + itoa(nowS-60) + `,"id":"s1","kind":"START","backend":"colab-a","sid":"sid-1","trace":"tr-1"}`,
		`{"ts":` + itoa(nowS-50) + `,"id":"s1","kind":"CONNECT","backend":"colab-a","sid":"sid-1","trace":"tr-1"}`,
		`{"ts":` + itoa(nowS-40) + `,"id":"s2","kind":"START","backend":"colab-a","sid":"sid-2","trace":"tr-2"}`,
		`{"ts":` + itoa(nowS-30) + `,"id":"s2","kind":"DISCONNECT","backend":"colab-a","sid":"sid-2","trace":"tr-2"}`,
	}, "\n")+"\n")
	leases := write("leases.json", `{"version":1,"leases":{}}`)
	colabLease := write("colab-lease.json", `{"version":1,"leases":[]}`)
	kaggleLease := write("kaggle-lease.json", `{"version":1,"leases":[]}`)
	dbPath := filepath.Join(dir, "bridge.db")
	res, err := dashcollect.CollectOnce(context.Background(), dashcollect.Options{
		DBPath: dbPath, BackendsPath: backends, SessionsPath: sessions,
		LeasesPath: leases, ColabLeasePath: colabLease, KaggleLeasePath: kaggleLease,
		ProviderStatusDirs: []string{providerDir},
		Now:                func() time.Time { return now },
	})
	if err != nil || !res.OK {
		t.Fatalf("collect res=%+v err=%v", res, err)
	}
	if res.Components.Rows != 4 {
		t.Fatalf("components rows=%d want 4 (3 config + 1 provider dynamic)", res.Components.Rows)
	}
	liveColab, liveKaggle, liveLocal := int64(1), int64(0), int64(0)
	legacy := &OverviewSummary{Pools: []OverviewPool{
		{Pool: OverviewPoolColab, Online: 2, Total: 2, Sessions: 1, LiveSessions: &liveColab},
		{Pool: OverviewPoolKaggle, Online: 0, Total: 1, Sessions: 0, LiveSessions: &liveKaggle},
		{Pool: OverviewPoolLocal, Online: 1, Total: 1, Sessions: 0, LiveSessions: &liveLocal},
	}}
	legacyCards := []Backend{
		{Name: "local-a", Local: true, OK: true},
		{Name: "colab-a", Kind: "colab", OK: true},
		{Name: "colab-dyn", Kind: "colab", Provider: "colab", OK: true},
		{Name: "kaggle-a", Kind: "kaggle", OK: false},
		{Name: "colab-lease-only", Kind: "colab", OK: true}, // uncollected dynamic
	}
	rep := buildDBReadShadowReport(context.Background(), dbPath, legacy, now.UnixMilli(), nil, legacyCards)
	byPool := map[string]DBReadShadowPool{}
	for _, p := range rep.Pools {
		byPool[p.Pool] = p
	}
	t.Logf("shadow status=%s summary=%s", rep.Status, summarizeDBReadShadow(&rep))
	// colab: online matches DB health; total UNKNOWN (lease-only dynamic
	// card in legacy scope, attributed); live_sessions matches (stale
	// DISCONNECT session not counted).
	colab := byPool[OverviewPoolColab]
	if m := colab.Metrics["components_online"]; m.Status != DBReadShadowStatusMatch || m.DB == nil || *m.DB != 2 {
		t.Fatalf("colab online=%+v want match db=2", m)
	}
	if m := colab.Metrics["components_total"]; m.Status != DBReadShadowStatusUnknown ||
		!strings.Contains(m.Detail, "dynamic") {
		t.Fatalf("colab total=%+v want UNKNOWN dynamic-scope attribution", m)
	}
	if m := colab.Metrics["live_sessions"]; m.Status != DBReadShadowStatusMatch || m.DB == nil || *m.DB != 1 {
		t.Fatalf("colab live_sessions=%+v want match db=1", m)
	}
	// kaggle 已移除：历史 legacy 池/卡/DB 行不产生 shadow 池。
	if len(rep.Pools) != 2 {
		t.Fatalf("shadow pools=%d want 2 (colab/local): %+v", len(rep.Pools), rep.Pools)
	}
	if _, ok := byPool[OverviewPoolKaggle]; ok {
		t.Fatalf("kaggle shadow pool must be absent: %+v", rep.Pools)
	}
	// local: no provider health source, but legacy counts local online
	// unconditionally (router.healthy local short-circuit); collector
	// mirrors it (local_synthetic) -> match db=1.
	if m := byPool[OverviewPoolLocal].Metrics["components_online"]; m.Status != DBReadShadowStatusMatch || m.DB == nil || *m.DB != 1 {
		t.Fatalf("local online=%+v want match db=1 (local_synthetic)", m)
	}
}
