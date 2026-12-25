package dash

// 黑盒验收：colab 兜底遥测残帧 bridge 侧契约。
//
// 只按契约断言，不看实现细节：provider-status JSON 文件 ->
// loadProviderStatuses -> providerCards -> 卡片 Telemetry 投影。
// 不引用任何实现新增签名，测试可原样套到实现树。
//
// 契约要点：
//   - backends[] 新增可空字段 mem_total_mb / mem_avail_mb /
//     captured_at_ms / acp_sessions，bridge 容忍解析（缺失/显式 null
//     都不得丢卡或整份文件失败）；
//   - 带齐四字段 + load 且新鲜：Telemetry.Complete=true，四值正确透传，
//     Stale=false，Source 仍为 provider_status（不冒充 measured）；
//   - 旧 fixture（无四字段）：Complete=false，四字段 nil
//     （缺失不伪造 0），其余投影不回归；
//   - captured_at_ms 过期（>2min）-> Stale=true；缺 captured_at_ms 但
//     文件 updated_at 新鲜 -> 不 stale（回退）；两者皆缺 -> Stale 且
//     reason 含 missing；
//   - acp_sessions=0 是真零（非 nil 且值 0）；负 mem 值 -> nil 且
//     Complete=false；
//   - stale->fresh：同一 backend 先旧 captured 后新 captured，
//     两次投影 Stale true->false。

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/telemetry"
)

// telProvAccNow 是固定时钟，保证新鲜/过期判定可复现。
var telProvAccNow = time.UnixMilli(1_797_500_000_000)

// telProvAccBody 组装一份 provider-status JSON。updatedFrag 是
// `,"updated_at":<sec>` 或空串；backendExtra 是拼进 backends[0] 的
// 额外字段片段（以逗号开头）或空串。
func telProvAccBody(updatedFrag, backendExtra string) string {
	return fmt.Sprintf(`{
  "provider": "colab",
  "kind": "leased"%s,
  "backends": [{
    "name": "colab-a", "state": "healthy", "health_ok": true,
    "load": 1.25, "mem_pct": 55,
    "sessions": {"active": 2, "max": 4},
    "lease": {"role": "warm", "remaining_s": 1800, "expires_at": 1797501800},
    "balance": null%s
  }],
  "events": []
}`, updatedFrag, backendExtra)
}

func telProvAccUpdated(sec int64) string {
	return fmt.Sprintf(`,"updated_at": %d`, sec)
}

// telProvAccCard 走完整 JSON->卡片链，返回 colab-a 卡片。
func telProvAccCard(t *testing.T, body string, now time.Time) Backend {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "colab.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	statuses := loadProviderStatuses(dir)
	if len(statuses) != 1 {
		t.Fatalf("provider-status JSON must parse into exactly one status, got %d: %+v", len(statuses), statuses)
	}
	cards := providerCards(statuses, nil, now)
	for _, c := range cards {
		if c.Name == "colab-a" {
			if c.Telemetry == nil {
				t.Fatalf("card telemetry projection missing: %+v", c)
			}
			return c
		}
	}
	t.Fatalf("colab-a card missing from projection: %+v", cards)
	return Backend{}
}

func telProvAccExpectI64(t *testing.T, field string, got *int64, want int64) {
	t.Helper()
	if got == nil {
		t.Fatalf("%s must be present (non-nil) with value %d, got nil", field, want)
	}
	if *got != want {
		t.Fatalf("%s = %d, want %d", field, *got, want)
	}
}

func telProvAccExpectNil(t *testing.T, field string, got *int64) {
	t.Helper()
	if got != nil {
		t.Fatalf("%s must stay nil when absent/invalid (missing is not a fabricated value), got %d", field, *got)
	}
}

// 带齐四字段 + load 的新鲜 fixture：Complete=true，四值透传，
// Stale=false，Source 仍为 provider_status。
func TestProviderTelemetryAcceptanceFreshCompletePassthrough(t *testing.T) {
	now := telProvAccNow
	captured := now.Add(-30 * time.Second).UnixMilli()
	extra := fmt.Sprintf(`,"mem_total_mb": 12288, "mem_avail_mb": 6144, "captured_at_ms": %d, "acp_sessions": 3`, captured)
	card := telProvAccCard(t, telProvAccBody(telProvAccUpdated(now.Add(-30*time.Second).Unix()), extra), now)
	v := card.Telemetry
	if !v.Complete {
		t.Fatalf("fresh fixture with all four fields + load must be Complete=true: %+v", v)
	}
	if v.Stale {
		t.Fatalf("fresh captured_at_ms must not be stale (reason=%q): %+v", v.StaleReason, v)
	}
	if v.Source != telemetry.SourceProviderStatus {
		t.Fatalf("source must stay provider_status, not impersonate measured: got %q", v.Source)
	}
	if v.Synthetic {
		t.Fatalf("provider-status telemetry must not be marked synthetic: %+v", v)
	}
	telProvAccExpectI64(t, "mem_total_mb", v.MemTotalMB, 12288)
	telProvAccExpectI64(t, "mem_avail_mb", v.MemAvailMB, 6144)
	telProvAccExpectI64(t, "captured_at_ms", v.CapturedAtMS, captured)
	telProvAccExpectI64(t, "acp_sessions", v.ACPSessions, 3)
	if v.Load1 == nil || *v.Load1 != 1.25 {
		t.Fatalf("load must pass through as load1=1.25: %+v", v)
	}
}

// acp_sessions=0 是真零：非 nil、值 0，且不妨碍 Complete。
func TestProviderTelemetryAcceptanceACPSessionsTrueZero(t *testing.T) {
	now := telProvAccNow
	captured := now.Add(-10 * time.Second).UnixMilli()
	extra := fmt.Sprintf(`,"mem_total_mb": 8192, "mem_avail_mb": 4096, "captured_at_ms": %d, "acp_sessions": 0`, captured)
	card := telProvAccCard(t, telProvAccBody(telProvAccUpdated(now.Add(-10*time.Second).Unix()), extra), now)
	v := card.Telemetry
	telProvAccExpectI64(t, "acp_sessions (true zero)", v.ACPSessions, 0)
	if !v.Complete {
		t.Fatalf("acp_sessions=0 is a reported value; fixture must still be Complete=true: %+v", v)
	}
	if v.Stale {
		t.Fatalf("fresh fixture must not be stale: %+v", v)
	}
}

// 旧 fixture（无四字段、无 updated_at）：Complete=false，四字段 nil，
// 其余投影不回归。
func TestProviderTelemetryAcceptanceOldFixtureMissingFieldsStayNil(t *testing.T) {
	now := telProvAccNow
	card := telProvAccCard(t, telProvAccBody("", ""), now)
	v := card.Telemetry
	if v.Complete {
		t.Fatalf("old fixture without the four fields must be Complete=false: %+v", v)
	}
	telProvAccExpectNil(t, "mem_total_mb", v.MemTotalMB)
	telProvAccExpectNil(t, "mem_avail_mb", v.MemAvailMB)
	telProvAccExpectNil(t, "captured_at_ms", v.CapturedAtMS)
	telProvAccExpectNil(t, "acp_sessions", v.ACPSessions)
	if v.Source != telemetry.SourceProviderStatus {
		t.Fatalf("source must stay provider_status: got %q", v.Source)
	}
	// 其余投影不回归。
	if card.Provider != "colab" || card.State != "online" || !card.OK {
		t.Fatalf("card identity/state regressed: %+v", card)
	}
	if card.Load1 != 1.25 || card.MemPct != 55 {
		t.Fatalf("card load/mem_pct regressed: load=%v mem_pct=%v", card.Load1, card.MemPct)
	}
	if card.Sessions != 2 || card.MaxSessions != 4 || card.MaxSessionsUnknown {
		t.Fatalf("card sessions regressed: %+v", card)
	}
	if v.Load1 == nil || *v.Load1 != 1.25 {
		t.Fatalf("telemetry load1 must still pass through for old fixture: %+v", v)
	}
	if v.MemPct == nil || *v.MemPct != 55 {
		t.Fatalf("telemetry mem_pct must still pass through for old fixture: %+v", v)
	}
}

// 四字段显式 null：容忍解析，不丢卡，值保持 nil，Complete=false；
// updated_at 新鲜时不 stale。
func TestProviderTelemetryAcceptanceExplicitNullsTolerated(t *testing.T) {
	now := telProvAccNow
	extra := `,"mem_total_mb": null, "mem_avail_mb": null, "captured_at_ms": null, "acp_sessions": null`
	card := telProvAccCard(t, telProvAccBody(telProvAccUpdated(now.Add(-30*time.Second).Unix()), extra), now)
	v := card.Telemetry
	if v.Complete {
		t.Fatalf("explicit nulls are not reported values; Complete must be false: %+v", v)
	}
	telProvAccExpectNil(t, "mem_total_mb", v.MemTotalMB)
	telProvAccExpectNil(t, "mem_avail_mb", v.MemAvailMB)
	telProvAccExpectNil(t, "acp_sessions", v.ACPSessions)
	if v.Stale {
		t.Fatalf("missing captured_at_ms with fresh updated_at must fall back, not stale (reason=%q): %+v", v.StaleReason, v)
	}
}

// captured_at_ms 过期（>2min）-> Stale=true，即使文件 updated_at 新鲜
// （captured 在场时以 captured 为准）。
func TestProviderTelemetryAcceptanceExpiredCapturedIsStale(t *testing.T) {
	now := telProvAccNow
	captured := now.Add(-10 * time.Minute).UnixMilli()
	extra := fmt.Sprintf(`,"mem_total_mb": 12288, "mem_avail_mb": 6144, "captured_at_ms": %d, "acp_sessions": 1`, captured)
	card := telProvAccCard(t, telProvAccBody(telProvAccUpdated(now.Add(-30*time.Second).Unix()), extra), now)
	v := card.Telemetry
	if !v.Stale {
		t.Fatalf("captured_at_ms older than 2min must be Stale=true: %+v", v)
	}
	telProvAccExpectI64(t, "captured_at_ms", v.CapturedAtMS, captured)
	telProvAccExpectI64(t, "mem_total_mb", v.MemTotalMB, 12288)
	telProvAccExpectI64(t, "mem_avail_mb", v.MemAvailMB, 6144)
	telProvAccExpectI64(t, "acp_sessions", v.ACPSessions, 1)
}

// 缺 captured_at_ms 但 updated_at 新鲜 -> 不 stale（回退），
// 其余三字段照常透传。
func TestProviderTelemetryAcceptanceMissingCapturedFallsBackToUpdatedAt(t *testing.T) {
	now := telProvAccNow
	extra := `,"mem_total_mb": 12288, "mem_avail_mb": 6144, "acp_sessions": 2`
	card := telProvAccCard(t, telProvAccBody(telProvAccUpdated(now.Add(-30*time.Second).Unix()), extra), now)
	v := card.Telemetry
	if v.Stale {
		t.Fatalf("missing captured_at_ms with fresh updated_at must not be stale (reason=%q): %+v", v.StaleReason, v)
	}
	telProvAccExpectI64(t, "mem_total_mb", v.MemTotalMB, 12288)
	telProvAccExpectI64(t, "mem_avail_mb", v.MemAvailMB, 6144)
	telProvAccExpectI64(t, "acp_sessions", v.ACPSessions, 2)
}

// captured_at_ms 与 updated_at 皆缺 -> Stale 且 reason 含 missing。
func TestProviderTelemetryAcceptanceMissingBothTimestampsStaleMissing(t *testing.T) {
	now := telProvAccNow
	extra := `,"mem_total_mb": 12288, "mem_avail_mb": 6144, "acp_sessions": 2`
	card := telProvAccCard(t, telProvAccBody("", extra), now)
	v := card.Telemetry
	if !v.Stale {
		t.Fatalf("no captured_at_ms and no updated_at must be Stale=true: %+v", v)
	}
	if !strings.Contains(v.StaleReason, "missing") {
		t.Fatalf("stale reason must contain %q, got %q", "missing", v.StaleReason)
	}
	if v.Complete {
		t.Fatalf("fixture without any timestamp must be Complete=false: %+v", v)
	}
	telProvAccExpectI64(t, "mem_total_mb", v.MemTotalMB, 12288)
	telProvAccExpectI64(t, "mem_avail_mb", v.MemAvailMB, 6144)
	telProvAccExpectI64(t, "acp_sessions", v.ACPSessions, 2)
}

// 负 mem 值 -> 该字段 nil 且 Complete=false；另一 mem 字段照常透传，
// 新鲜度不受影响。
func TestProviderTelemetryAcceptanceNegativeMemBecomesNil(t *testing.T) {
	now := telProvAccNow
	captured := now.Add(-30 * time.Second).UnixMilli()
	cases := []struct {
		name       string
		extra      string
		nilField   string
		keptField  string
		keptGetter func(*telemetry.View) *int64
		keptWant   int64
		nilGetter  func(*telemetry.View) *int64
	}{
		{
			name:       "negative mem_total_mb",
			extra:      fmt.Sprintf(`,"mem_total_mb": -1, "mem_avail_mb": 6144, "captured_at_ms": %d, "acp_sessions": 1`, captured),
			nilField:   "mem_total_mb",
			nilGetter:  func(v *telemetry.View) *int64 { return v.MemTotalMB },
			keptField:  "mem_avail_mb",
			keptGetter: func(v *telemetry.View) *int64 { return v.MemAvailMB },
			keptWant:   6144,
		},
		{
			name:       "negative mem_avail_mb",
			extra:      fmt.Sprintf(`,"mem_total_mb": 12288, "mem_avail_mb": -512, "captured_at_ms": %d, "acp_sessions": 1`, captured),
			nilField:   "mem_avail_mb",
			nilGetter:  func(v *telemetry.View) *int64 { return v.MemAvailMB },
			keptField:  "mem_total_mb",
			keptGetter: func(v *telemetry.View) *int64 { return v.MemTotalMB },
			keptWant:   12288,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			card := telProvAccCard(t, telProvAccBody(telProvAccUpdated(now.Add(-30*time.Second).Unix()), tc.extra), now)
			v := card.Telemetry
			telProvAccExpectNil(t, tc.nilField+" (negative)", tc.nilGetter(v))
			telProvAccExpectI64(t, tc.keptField, tc.keptGetter(v), tc.keptWant)
			if v.Complete {
				t.Fatalf("negative %s must make Complete=false: %+v", tc.nilField, v)
			}
			if v.Stale {
				t.Fatalf("fresh captured_at_ms must not be stale: %+v", v)
			}
			if v.Source != telemetry.SourceProviderStatus {
				t.Fatalf("source must stay provider_status: got %q", v.Source)
			}
		})
	}
}

// stale->fresh：同一 backend 先旧 captured 后新 captured，
// 两次投影 Stale true->false。
func TestProviderTelemetryAcceptanceStaleThenFreshSameBackend(t *testing.T) {
	now := telProvAccNow
	updated := telProvAccUpdated(now.Add(-30 * time.Second).Unix())

	oldCaptured := now.Add(-10 * time.Minute).UnixMilli()
	oldExtra := fmt.Sprintf(`,"mem_total_mb": 12288, "mem_avail_mb": 6144, "captured_at_ms": %d, "acp_sessions": 1`, oldCaptured)
	oldCard := telProvAccCard(t, telProvAccBody(updated, oldExtra), now)
	if !oldCard.Telemetry.Stale {
		t.Fatalf("first projection with old captured_at_ms must be Stale=true: %+v", oldCard.Telemetry)
	}
	telProvAccExpectI64(t, "captured_at_ms (old)", oldCard.Telemetry.CapturedAtMS, oldCaptured)

	newCaptured := now.Add(-15 * time.Second).UnixMilli()
	newExtra := fmt.Sprintf(`,"mem_total_mb": 12288, "mem_avail_mb": 6144, "captured_at_ms": %d, "acp_sessions": 1`, newCaptured)
	newCard := telProvAccCard(t, telProvAccBody(updated, newExtra), now)
	if newCard.Telemetry.Stale {
		t.Fatalf("second projection with fresh captured_at_ms must be Stale=false (reason=%q): %+v",
			newCard.Telemetry.StaleReason, newCard.Telemetry)
	}
	telProvAccExpectI64(t, "captured_at_ms (new)", newCard.Telemetry.CapturedAtMS, newCaptured)
	if !newCard.Telemetry.Complete {
		t.Fatalf("fresh complete fixture must be Complete=true: %+v", newCard.Telemetry)
	}
}
