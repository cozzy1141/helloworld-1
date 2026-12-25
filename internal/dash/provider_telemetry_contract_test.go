package dash

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/telemetry"
)

// colab 兜底遥测残帧契约：provider-status JSON 的 backend 可携带
// mem_total_mb/mem_avail_mb/captured_at_ms/acp_sessions 四个可空字段。
// 全链走 fixture 文件 → loadProviderStatuses → providerCards → Telemetry view。
//
// 裁决（本测试明示）：
//   - Complete = 字段齐备（四新字段经 Normalize 后非 nil，且 load>0；
//     load 零值沿现行口径视为缺失，因 provider JSON 不保留字段存在性）。
//     source 仍为 provider_status，不冒充 measured。
//   - Stale 与 Complete 正交：Stale 只看时间新鲜度。字段齐备但
//     captured_at_ms 过期 ⇒ Complete=true 且 Stale=true，不洗白。
//   - captured_at_ms 优先于文件 updated_at（哪怕 updated_at 更新鲜）；
//     captured_at_ms 缺失/非法时 view 时间戳回退 updated_at 供 stale
//     判定，但回退不算 captured 齐备，Complete 仍为 false。
//   - 缺失/负值一律 nil，绝不伪造 0；acp_sessions=0 是真实上报，保留非 nil。

func providerTelemetryCardFromFixture(t *testing.T, fixture string, now time.Time) (Backend, ProviderBackendStatus) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "colab.json"), []byte(fixture), 0o644); err != nil {
		t.Fatal(err)
	}
	statuses := loadProviderStatuses(dir)
	if len(statuses) != 1 || len(statuses[0].Backends) != 1 {
		t.Fatalf("fixture parse wrong: %+v", statuses)
	}
	cards := providerCards(statuses, nil, now)
	if len(cards) != 1 || cards[0].Telemetry == nil {
		t.Fatalf("provider card/telemetry missing: %+v", cards)
	}
	return cards[0], statuses[0].Backends[0]
}

func backendJSONKeys(t *testing.T, b ProviderBackendStatus) map[string]any {
	t.Helper()
	raw, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestProviderTelemetryContractCompleteFresh(t *testing.T) {
	now := time.UnixMilli(1_797_500_000_000)
	capturedMS := now.Add(-5 * time.Second).UnixMilli()
	// updated_at 故意过期：captured_at_ms 必须优先，Stale 不得被文件时间拖旧。
	updatedAt := now.Add(-time.Hour).Unix()
	fixture := fmt.Sprintf(`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[{
		"name":"colab-a","state":"healthy","health_ok":true,"load":1.25,"mem_pct":55,
		"mem_total_mb":12288,"mem_avail_mb":8192,"captured_at_ms":%d,"acp_sessions":3,
		"sessions":{"active":2,"max":4}}]}`, updatedAt, capturedMS)
	card, backend := providerTelemetryCardFromFixture(t, fixture, now)
	v := card.Telemetry
	if !v.Complete {
		t.Fatalf("all telemetry fields present must be Complete: %+v", v)
	}
	if v.Source != telemetry.SourceProviderStatus {
		t.Fatalf("complete provider telemetry must not impersonate measured: %+v", v)
	}
	if v.Stale || v.StaleReason != "" {
		t.Fatalf("fresh captured_at_ms must not be stale: %+v", v)
	}
	if v.MemTotalMB == nil || *v.MemTotalMB != 12288 ||
		v.MemAvailMB == nil || *v.MemAvailMB != 8192 ||
		v.ACPSessions == nil || *v.ACPSessions != 3 ||
		v.CapturedAtMS == nil || *v.CapturedAtMS != capturedMS {
		t.Fatalf("telemetry values wrong: %+v", v)
	}
	if v.Load1 == nil || *v.Load1 != 1.25 || v.MemPct == nil || *v.MemPct != 55 {
		t.Fatalf("load/mem_pct projection lost: %+v", v)
	}
	keys := backendJSONKeys(t, backend)
	for _, k := range []string{"mem_total_mb", "mem_avail_mb", "captured_at_ms", "acp_sessions"} {
		if _, ok := keys[k]; !ok {
			t.Fatalf("parsed backend dropped %s: %v", k, keys)
		}
	}
}

func TestProviderTelemetryContractLegacyMissingFields(t *testing.T) {
	now := time.UnixMilli(1_797_500_000_000)
	updatedAt := now.Add(-5 * time.Second).Unix()
	fixture := fmt.Sprintf(`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[{
		"name":"colab-a","state":"healthy","health_ok":true,"load":1.25,"mem_pct":55,
		"sessions":{"active":2,"max":4}}]}`, updatedAt)
	card, backend := providerTelemetryCardFromFixture(t, fixture, now)
	v := card.Telemetry
	if v.Complete {
		t.Fatalf("legacy fixture without telemetry fields must be incomplete: %+v", v)
	}
	if v.MemTotalMB != nil || v.MemAvailMB != nil || v.ACPSessions != nil {
		t.Fatalf("missing fields must stay nil, never fabricated zero: %+v", v)
	}
	// captured_at_ms 缺失：view 时间戳回退 updated_at（仅供 stale 判定），
	// 解析层四字段本身仍为缺失（重序列化不得出现）。
	if v.CapturedAtMS == nil || *v.CapturedAtMS != updatedAt*1000 {
		t.Fatalf("missing captured_at_ms must fall back to updated_at: %+v", v)
	}
	if v.Stale {
		t.Fatalf("fresh updated_at fallback must not be stale: %+v", v)
	}
	keys := backendJSONKeys(t, backend)
	for _, k := range []string{"mem_total_mb", "mem_avail_mb", "captured_at_ms", "acp_sessions"} {
		if _, ok := keys[k]; ok {
			t.Fatalf("legacy backend fabricated %s: %v", k, keys)
		}
	}
}

func TestProviderTelemetryContractStaleButComplete(t *testing.T) {
	now := time.UnixMilli(1_797_500_000_000)
	capturedMS := now.Add(-10 * time.Minute).UnixMilli()
	// updated_at 新鲜也不得洗白过期的 captured_at_ms。
	updatedAt := now.Add(-5 * time.Second).Unix()
	fixture := fmt.Sprintf(`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[{
		"name":"colab-a","state":"healthy","health_ok":true,"load":1.25,"mem_pct":55,
		"mem_total_mb":12288,"mem_avail_mb":8192,"captured_at_ms":%d,"acp_sessions":3,
		"sessions":{"active":2,"max":4}}]}`, updatedAt, capturedMS)
	card, _ := providerTelemetryCardFromFixture(t, fixture, now)
	v := card.Telemetry
	// 裁决：Complete（齐备）与 Stale（新鲜度）正交，过期不撤销齐备、
	// 齐备不洗白过期。
	if !v.Complete {
		t.Fatalf("expired but field-complete telemetry stays Complete: %+v", v)
	}
	if !v.Stale || v.StaleReason != "age_exceeded" {
		t.Fatalf("expired captured_at_ms must be stale: %+v", v)
	}
	if v.CapturedAtMS == nil || *v.CapturedAtMS != capturedMS {
		t.Fatalf("captured_at_ms must win over fresher updated_at: %+v", v)
	}
}

func TestProviderTelemetryContractACPSessionsZeroRetained(t *testing.T) {
	now := time.UnixMilli(1_797_500_000_000)
	capturedMS := now.Add(-5 * time.Second).UnixMilli()
	updatedAt := now.Add(-5 * time.Second).Unix()
	fixture := fmt.Sprintf(`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[{
		"name":"colab-a","state":"healthy","health_ok":true,"load":0.5,"mem_pct":20,
		"mem_total_mb":12288,"mem_avail_mb":11000,"captured_at_ms":%d,"acp_sessions":0,
		"sessions":{"active":0,"max":4}}]}`, updatedAt, capturedMS)
	card, backend := providerTelemetryCardFromFixture(t, fixture, now)
	v := card.Telemetry
	if v.ACPSessions == nil || *v.ACPSessions != 0 {
		t.Fatalf("explicit acp_sessions=0 must be retained non-nil: %+v", v)
	}
	if !v.Complete || v.Stale {
		t.Fatalf("zero sessions with all fields fresh must be complete/not stale: %+v", v)
	}
	if got, ok := backendJSONKeys(t, backend)["acp_sessions"]; !ok || got != float64(0) {
		t.Fatalf("acp_sessions=0 lost in parsed backend: %v", backendJSONKeys(t, backend))
	}
}

func TestProviderTelemetryContractNegativeValuesNilled(t *testing.T) {
	now := time.UnixMilli(1_797_500_000_000)
	updatedAt := now.Add(-5 * time.Second).Unix()
	fixture := fmt.Sprintf(`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[{
		"name":"colab-a","state":"healthy","health_ok":true,"load":1.25,"mem_pct":55,
		"mem_total_mb":-1,"mem_avail_mb":-5,"captured_at_ms":-100,"acp_sessions":-2,
		"sessions":{"active":2,"max":4}}]}`, updatedAt)
	card, _ := providerTelemetryCardFromFixture(t, fixture, now)
	v := card.Telemetry
	if v.MemTotalMB != nil || v.MemAvailMB != nil || v.ACPSessions != nil {
		t.Fatalf("negative values must normalize to nil: %+v", v)
	}
	if v.Complete {
		t.Fatalf("negative values must not count toward Complete: %+v", v)
	}
	// captured_at_ms 非法 → nil → 回退 updated_at 判 stale（新鲜 ⇒ 不 stale）。
	if v.CapturedAtMS == nil || *v.CapturedAtMS != updatedAt*1000 || v.Stale {
		t.Fatalf("invalid captured_at_ms must fall back to updated_at: %+v", v)
	}
}

func TestProviderTelemetryContractCapturedMissingFallbackNotComplete(t *testing.T) {
	now := time.UnixMilli(1_797_500_000_000)
	updatedAt := now.Add(-5 * time.Second).Unix()
	fixture := fmt.Sprintf(`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[{
		"name":"colab-a","state":"healthy","health_ok":true,"load":1.25,"mem_pct":55,
		"mem_total_mb":12288,"mem_avail_mb":8192,"acp_sessions":3,
		"sessions":{"active":2,"max":4}}]}`, updatedAt)
	card, _ := providerTelemetryCardFromFixture(t, fixture, now)
	v := card.Telemetry
	// 回退时间戳只供 stale 判定，不冒充 captured 齐备。
	if v.Complete {
		t.Fatalf("updated_at fallback must not make telemetry Complete: %+v", v)
	}
	if v.Stale || v.CapturedAtMS == nil || *v.CapturedAtMS != updatedAt*1000 {
		t.Fatalf("fresh fallback timestamp expected: %+v", v)
	}
	if v.MemTotalMB == nil || *v.MemTotalMB != 12288 || v.ACPSessions == nil || *v.ACPSessions != 3 {
		t.Fatalf("present fields must still project: %+v", v)
	}
}

func TestProviderTelemetryContractLoadZeroNotComplete(t *testing.T) {
	now := time.UnixMilli(1_797_500_000_000)
	capturedMS := now.Add(-5 * time.Second).UnixMilli()
	updatedAt := now.Add(-5 * time.Second).Unix()
	// load 缺失（零值）：provider JSON 不保留存在性，沿现行口径视为缺失。
	fixture := fmt.Sprintf(`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[{
		"name":"colab-a","state":"healthy","health_ok":true,"mem_pct":55,
		"mem_total_mb":12288,"mem_avail_mb":8192,"captured_at_ms":%d,"acp_sessions":3,
		"sessions":{"active":2,"max":4}}]}`, updatedAt, capturedMS)
	card, _ := providerTelemetryCardFromFixture(t, fixture, now)
	v := card.Telemetry
	if v.Load1 != nil {
		t.Fatalf("zero/absent load must stay nil: %+v", v)
	}
	if v.Complete {
		t.Fatalf("missing load must block Complete: %+v", v)
	}
	if v.Stale {
		t.Fatalf("fresh captured_at_ms must not be stale: %+v", v)
	}
}

func TestProviderTelemetryContractFutureCapturedDiscarded(t *testing.T) {
	now := time.UnixMilli(1_797_500_000_000)
	fixture := fmt.Sprintf(`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[{
		"name":"colab-a","state":"healthy","health_ok":true,"load":1.25,
		"mem_total_mb":12288,"mem_avail_mb":8192,"captured_at_ms":%d,"acp_sessions":3}]}`,
		now.Add(-time.Hour).Unix(), now.Add(time.Hour).UnixMilli())
	card, _ := providerTelemetryCardFromFixture(t, fixture, now)
	v := card.Telemetry
	if v.Complete || !v.Stale {
		t.Fatalf("future captured_at_ms must be discarded, not fake-fresh complete: %+v", v)
	}
}

func TestProviderTelemetryContractMemTotalZeroPlaceholder(t *testing.T) {
	now := time.UnixMilli(1_797_500_000_000)
	fixture := fmt.Sprintf(`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[{
		"name":"colab-a","state":"healthy","health_ok":true,"load":1.25,
		"mem_total_mb":0,"mem_avail_mb":8192,"captured_at_ms":%d,"acp_sessions":3}]}`,
		now.Unix(), now.Add(-5*time.Second).UnixMilli())
	card, _ := providerTelemetryCardFromFixture(t, fixture, now)
	v := card.Telemetry
	if v.Complete || v.MemTotalMB != nil {
		t.Fatalf("mem_total_mb=0 placeholder must be nil and not complete: %+v", v)
	}
}
