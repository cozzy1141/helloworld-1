package dash

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

// provider-fallback red tests (phase=red, test only).
// row_id=provider-fallback change_kind=resilience
// required classes: integration / chaos / regression (+ snapshot/e2e text
// assertions for S6 behavior).
// then_hash=c24256d29ced59acc3533ea31b77a0d4af800f5e5d73db1d2ac2ad4569903476
//
// Frozen target symbols (implementation must land in green, tests untouched):
//   - type ProviderEvidence
//   - type ProviderAttempt
//   - type ProviderBadge
//   - func BuildProviderBadge(ProviderEvidence) ProviderBadge
//   - func ProviderEnvelopeEntry(ProviderEvidence) map[string]any
//   - func ProviderBadgeHTML(ProviderEvidence) string
//
// true_row_keywords: provider-badge, provider_fallback
// Persistent evidence surfaces: channel_probe DB rows and provider_fallback
// decision events. The dash badge/entry only presents those persisted facts;
// it never re-runs Decide or preflight.
//
// S1-S8 mapping:
//   S1 happy      -> TestProviderBadgeRedS1PrimaryOK
//   S2 boundary   -> TestProviderBadgeRedS2BoundaryTransientStaleEmptyChain
//   S3 error      -> TestProviderBadgeRedS3AllDownError
//   S4 wiring     -> TestProviderBadgeRedS4EntrySourceBinding
//   S5 regression -> TestProviderBadgeRedS5BindingAndForbiddenChain
//   S6 behavior   -> TestProviderBadgeRedS6BehaviorOverviewText
//   S7 lifecycle  -> TestProviderBadgeRedS7LifecycleRemoveRestore
//   S8 present.   -> TestProviderBadgeRedS8PresentationNoDataNeutral

var redBadgeNow = time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)

func redBadgeFreshEvidence() ProviderEvidence {
	return ProviderEvidence{
		Source:             "provider_fallback",
		Injected:           true,
		TickerEnabled:      true,
		Primary:            "gptload",
		Effective:          "gptload",
		ObservedAt:         redBadgeNow.Add(-30 * time.Second),
		Now:                redBadgeNow,
		StableModel:        "deepseek-v4.1-flash",
		TransientThreshold: 2,
		Chain:              []string{"gptload/deepseek-v4.1-flash", "cpa/deepseek-v4.1-flash"},
		Attempts:           []ProviderAttempt{{Provider: "gptload", Classification: "ok"}},
	}
}

func redBadgeEntryJSON(t *testing.T, entry map[string]any) string {
	t.Helper()
	raw, err := json.Marshal(entry)
	if err != nil {
		t.Fatalf("provider_fallback entry must be JSON serialisable: %v", err)
	}
	return string(raw)
}

func redBadgeStatus(t *testing.T, entry map[string]any) string {
	t.Helper()
	v, ok := entry["status"].(string)
	if !ok {
		t.Fatalf("provider_fallback entry missing string status: %v", entry)
	}
	return v
}

// S1 happy: primary probe ok -> effective=primary, attempts only primary,
// dash badge shows primary provider name with no fallback marker; entry ok.
func TestProviderBadgeRedS1PrimaryOK(t *testing.T) {
	ev := redBadgeFreshEvidence()
	b := BuildProviderBadge(ev)
	if b.Status != "ok" || b.Tone != "ok" || b.Red {
		t.Fatalf("S1 badge status/tone/red = %q/%q/%v, want ok/ok/false", b.Status, b.Tone, b.Red)
	}
	if b.Provider != "gptload" || !strings.Contains(b.Text, "gptload") {
		t.Fatalf("S1 badge must show primary provider gptload, got %+v", b)
	}
	if strings.Contains(strings.ToLower(b.Text), "fallback") || b.Fallback {
		t.Fatalf("S1 primary-ok badge must not carry fallback marker: %+v", b)
	}
	entry := ProviderEnvelopeEntry(ev)
	if got := redBadgeStatus(t, entry); got != "ok" {
		t.Fatalf("S1 provider_fallback entry status = %q, want ok", got)
	}
	if got, _ := entry["effective"].(string); got != "gptload" {
		t.Fatalf("S1 entry effective = %q, want gptload", got)
	}
	if got, _ := entry["primary"].(string); got != "gptload" {
		t.Fatalf("S1 entry primary = %q, want gptload", got)
	}
	raw := redBadgeEntryJSON(t, entry)
	if strings.Contains(raw, `"cpa"`) || strings.Contains(raw, "local-subagent") {
		t.Fatalf("S1 entry attempts/presentation must only contain primary provider: %s", raw)
	}
	html := ProviderBadgeHTML(ev)
	if !strings.Contains(html, "gptload") || strings.Contains(strings.ToLower(html), "fallback") {
		t.Fatalf("S1 badge HTML = %q, want gptload and no fallback marker", html)
	}
}

// S2 boundary: one transient below threshold does not switch; stale snapshot
// (>5m) reports UNKNOWN and never old effective; empty chain matches the
// current single-gptload behaviour.
func TestProviderBadgeRedS2BoundaryTransientStaleEmptyChain(t *testing.T) {
	t.Run("single-transient-under-threshold", func(t *testing.T) {
		ev := redBadgeFreshEvidence()
		ev.TransientFailures = 1
		ev.TransientThreshold = 2
		ev.Attempts = []ProviderAttempt{{Provider: "gptload", Classification: "timeout"}}
		b := BuildProviderBadge(ev)
		if b.Status != "ok" || b.Provider != "gptload" || b.Fallback {
			t.Fatalf("S2 single transient must not switch badge to fallback: %+v", b)
		}
		if strings.Contains(strings.ToLower(b.Text), "fallback") {
			t.Fatalf("S2 single transient badge text must stay primary: %q", b.Text)
		}
		entry := ProviderEnvelopeEntry(ev)
		if got := redBadgeStatus(t, entry); got != "ok" {
			t.Fatalf("S2 single transient entry status = %q, want ok", got)
		}
	})

	t.Run("stale-snapshot-over-5m", func(t *testing.T) {
		ev := redBadgeFreshEvidence()
		ev.ObservedAt = redBadgeNow.Add(-5*time.Minute - time.Second)
		b := BuildProviderBadge(ev)
		if b.Status != "unknown" {
			t.Fatalf("S2 stale badge status = %q, want unknown", b.Status)
		}
		if !strings.Contains(strings.ToUpper(b.Text), "UNKNOWN") {
			t.Fatalf("S2 stale badge text = %q, want UNKNOWN", b.Text)
		}
		if strings.Contains(b.Text, "gptload") {
			t.Fatalf("S2 stale badge must not show old effective provider: %q", b.Text)
		}
		entry := ProviderEnvelopeEntry(ev)
		if got := redBadgeStatus(t, entry); got != "unknown" {
			t.Fatalf("S2 stale entry status = %q, want unknown", got)
		}
		if got, _ := entry["effective"].(string); got != "" {
			t.Fatalf("S2 stale entry must not expose old effective, got %q", got)
		}
	})

	t.Run("exactly-5m-still-fresh", func(t *testing.T) {
		ev := redBadgeFreshEvidence()
		ev.ObservedAt = redBadgeNow.Add(-5 * time.Minute)
		b := BuildProviderBadge(ev)
		if b.Status != "ok" || b.Provider != "gptload" {
			t.Fatalf("S2 exactly 5m snapshot should still be fresh: %+v", b)
		}
	})

	t.Run("empty-chain-single-gptload", func(t *testing.T) {
		ev := redBadgeFreshEvidence()
		ev.Chain = nil
		b := BuildProviderBadge(ev)
		if b.Status != "ok" || b.Provider != "gptload" || !strings.Contains(b.Text, "gptload") {
			t.Fatalf("S2 empty chain must present like single gptload: %+v", b)
		}
		if b.Fallback || strings.Contains(strings.ToLower(b.Text), "fallback") {
			t.Fatalf("S2 empty chain must not present fallback: %+v", b)
		}
		entry := ProviderEnvelopeEntry(ev)
		if got := redBadgeStatus(t, entry); got != "ok" {
			t.Fatalf("S2 empty chain entry status = %q, want ok", got)
		}
		if got, _ := entry["effective"].(string); got != "gptload" {
			t.Fatalf("S2 empty chain entry effective = %q, want gptload", got)
		}
		raw := redBadgeEntryJSON(t, entry)
		if strings.Contains(raw, "cpa") || strings.Contains(raw, "local-subagent") {
			t.Fatalf("S2 empty chain must not invent fallback providers: %s", raw)
		}
	})
}

// S3 error: all providers down -> chart/badge red all-down text + entry status
// error, distinct from expected no_data.
func TestProviderBadgeRedS3AllDownError(t *testing.T) {
	ev := redBadgeFreshEvidence()
	ev.AllDown = true
	ev.Effective = ""
	ev.Fallback = false
	ev.Attempts = []ProviderAttempt{
		{Provider: "gptload", Classification: "auth"},
		{Provider: "cpa", Classification: "rate_limited"},
	}
	b := BuildProviderBadge(ev)
	if b.Status != "error" || b.Tone != "error" || !b.Red {
		t.Fatalf("S3 all-down badge = %+v, want status/tone error and red", b)
	}
	if !strings.Contains(b.Text, "全挂") {
		t.Fatalf("S3 all-down badge text = %q, want screenshot-identifiable 全挂", b.Text)
	}
	if strings.Contains(strings.ToLower(b.Text), "no data") {
		t.Fatalf("S3 all-down must not be presented as no_data: %q", b.Text)
	}
	entry := ProviderEnvelopeEntry(ev)
	if got := redBadgeStatus(t, entry); got != "error" {
		t.Fatalf("S3 all-down entry status = %q, want error (not no_data)", got)
	}
	if noData, _ := entry["no_data"].(bool); noData {
		t.Fatalf("S3 all-down entry no_data must be false: %v", entry)
	}
	if red, _ := entry["red"].(bool); !red {
		t.Fatalf("S3 all-down entry red must be true: %v", entry)
	}
	html := ProviderBadgeHTML(ev)
	if !strings.Contains(html, "全挂") {
		t.Fatalf("S3 all-down HTML missing red 全挂 text: %q", html)
	}
	if !strings.Contains(html, "error") && !strings.Contains(html, "bad") {
		t.Fatalf("S3 all-down HTML missing red/error class: %q", html)
	}
}

// S4 wiring: entry reads persisted channel_probe/Decide results verbatim and
// keeps source binding + true-row keywords instead of recalculating Decide.
func TestProviderBadgeRedS4EntrySourceBinding(t *testing.T) {
	for _, source := range []string{"channel_probe", "provider_fallback"} {
		t.Run(source, func(t *testing.T) {
			ev := redBadgeFreshEvidence()
			ev.Source = source
			// Decision already persisted effective=cpa; badge/entry must copy it
			// and never recompute from attempts.
			ev.Effective = "cpa"
			ev.Fallback = true
			ev.Attempts = []ProviderAttempt{
				{Provider: "gptload", Classification: "ok"},
				{Provider: "cpa", Classification: "ok"},
			}
			entry := ProviderEnvelopeEntry(ev)
			if got, _ := entry["source"].(string); got != source {
				t.Fatalf("S4 entry source = %q, want bound persisted source %q", got, source)
			}
			if got, _ := entry["effective"].(string); got != "cpa" {
				t.Fatalf("S4 entry must copy persisted Decide effective=cpa, got %q", got)
			}
			if got, _ := entry["kind"].(string); got != "provider_fallback" {
				t.Fatalf("S4 entry kind = %q, want provider_fallback", got)
			}
			raw := redBadgeEntryJSON(t, entry)
			for _, kw := range []string{"provider-badge", "provider_fallback"} {
				if !strings.Contains(raw, kw) {
					t.Fatalf("S4 entry missing true-row keyword %q: %s", kw, raw)
				}
			}
		})
	}
}

// S5 regression: STABLE_MODEL binding presentation is not rewritten by
// failover; forbidden -1214/subq tokens never appear in badge/chain render.
func TestProviderBadgeRedS5BindingAndForbiddenChain(t *testing.T) {
	ev := redBadgeFreshEvidence()
	ev.StableModel = "STABLE_MODEL=deepseek-v4.1-flash"
	ev.Effective = "cpa"
	ev.Fallback = true
	ev.Chain = []string{
		"subq/deepseek-v4.1-flash",
		"gptload/deepseek-v4.1-flash-1214",
		"gptload/deepseek-v4.1-flash",
		"cpa/deepseek-v4.1-flash",
	}
	ev.Attempts = []ProviderAttempt{
		{Provider: "gptload", Classification: "rate_limited"},
		{Provider: "cpa", Classification: "ok"},
	}
	b := BuildProviderBadge(ev)
	if b.Status != "fallback" || b.Tone != "warn" || !b.Fallback {
		t.Fatalf("S5 fallback badge = %+v, want fallback/warn", b)
	}
	if !strings.Contains(b.Text, "cpa") || !strings.Contains(strings.ToLower(b.Text), "fallback") {
		t.Fatalf("S5 fallback badge text = %q, want cpa + fallback", b.Text)
	}
	entry := ProviderEnvelopeEntry(ev)
	if got, _ := entry["stable_model"].(string); got != "STABLE_MODEL=deepseek-v4.1-flash" {
		t.Fatalf("S5 stable_model binding rewritten by fallback: %q", got)
	}
	if got, _ := entry["effective"].(string); got != "cpa" {
		t.Fatalf("S5 effective = %q, want cpa", got)
	}
	raw := redBadgeEntryJSON(t, entry)
	html := ProviderBadgeHTML(ev)
	for name, surface := range map[string]string{
		"badge-text": b.Text,
		"badge-html": html,
		"entry-json": raw,
	} {
		if strings.Contains(surface, "-1214") {
			t.Fatalf("S5 %s leaks forbidden -1214 model: %s", name, surface)
		}
		if strings.Contains(surface, "subq") {
			t.Fatalf("S5 %s leaks forbidden subq provider: %s", name, surface)
		}
	}
}

// S6 behavior: overview badge is a screenshot-identifiable render object with
// text assertions (snapshot/Playwright text hits, screenshot alone not enough).
func TestProviderBadgeRedS6BehaviorOverviewText(t *testing.T) {
	t.Run("fallback-badge-text-and-render-object", func(t *testing.T) {
		ev := redBadgeFreshEvidence()
		ev.Effective = "cpa"
		ev.Fallback = true
		html := ProviderBadgeHTML(ev)
		if !strings.Contains(html, `id="providerBadge"`) {
			t.Fatalf("S6 overview render object missing id=providerBadge: %q", html)
		}
		if !strings.Contains(html, "provider-badge") {
			t.Fatalf("S6 overview render object missing provider-badge class: %q", html)
		}
		for _, want := range []string{"cpa", "fallback"} {
			if !strings.Contains(strings.ToLower(html), strings.ToLower(want)) {
				t.Fatalf("S6 fallback HTML missing %q: %q", want, html)
			}
		}
	})

	t.Run("all-down-red-badge", func(t *testing.T) {
		ev := redBadgeFreshEvidence()
		ev.AllDown = true
		ev.Effective = ""
		html := ProviderBadgeHTML(ev)
		if !strings.Contains(html, "全挂") {
			t.Fatalf("S6 all-down HTML missing 全挂: %q", html)
		}
		if !strings.Contains(html, "error") && !strings.Contains(html, "bad") {
			t.Fatalf("S6 all-down HTML missing red/error marker: %q", html)
		}
	})

	t.Run("overview-page-includes-badge-render-object", func(t *testing.T) {
		raw, err := os.ReadFile("page.html")
		if err != nil {
			t.Fatalf("S6 overview page.html snapshot missing: %v", err)
		}
		src := string(raw)
		for _, want := range []string{"providerBadge", "provider-badge", "provider 探针未注入"} {
			if !strings.Contains(src, want) {
				t.Fatalf("S6 overview text snapshot missing %q", want)
			}
		}
	})
}

// S7 lifecycle: after removing a provider the badge/entry leave no stale old
// provider row; after recovery the main provider presentation returns.
// Lifecycle four questions (owner surfaces authoritative):
//
//	who registers: channel-health config channel + SESSION_PI_API_KEY(_FALLBACK) secret
//	who removes:    config channel deletion or Actions secret removal
//	after removal:  chain drops provider, dash badge/entry shows no residual row
//	recovery:       2 ticks probe ok switches badge back to primary
func TestProviderBadgeRedS7LifecycleRemoveRestore(t *testing.T) {
	t.Run("removed-provider-no-residual", func(t *testing.T) {
		ev := redBadgeFreshEvidence()
		ev.Primary = "cpa"
		ev.Effective = "cpa"
		ev.Chain = []string{"cpa/deepseek-v4.1-flash"}
		ev.Attempts = []ProviderAttempt{{Provider: "cpa", Classification: "ok"}}
		b := BuildProviderBadge(ev)
		entry := ProviderEnvelopeEntry(ev)
		raw := redBadgeEntryJSON(t, entry)
		html := ProviderBadgeHTML(ev)
		for name, surface := range map[string]string{
			"badge-text": b.Text,
			"badge-html": html,
			"entry-json": raw,
		} {
			if strings.Contains(surface, "gptload") {
				t.Fatalf("S7 %s has residual removed provider gptload: %s", name, surface)
			}
		}
		if b.Status != "ok" || !strings.Contains(b.Text, "cpa") {
			t.Fatalf("S7 post-removal badge = %+v, want cpa ok", b)
		}
	})

	t.Run("recovered-primary-switched-back", func(t *testing.T) {
		ev := redBadgeFreshEvidence()
		ev.Effective = "gptload"
		ev.Fallback = false
		ev.Chain = []string{"gptload/deepseek-v4.1-flash", "cpa/deepseek-v4.1-flash"}
		ev.Attempts = []ProviderAttempt{{Provider: "gptload", Classification: "ok"}}
		b := BuildProviderBadge(ev)
		if b.Status != "ok" || b.Provider != "gptload" {
			t.Fatalf("S7 recovered badge = %+v, want primary gptload ok", b)
		}
		if strings.Contains(strings.ToLower(b.Text), "fallback") || b.Fallback {
			t.Fatalf("S7 recovered badge must not keep fallback marker: %+v", b)
		}
		entry := ProviderEnvelopeEntry(ev)
		if got := redBadgeStatus(t, entry); got != "ok" {
			t.Fatalf("S7 recovered entry status = %q, want ok", got)
		}
		if got, _ := entry["effective"].(string); got != "gptload" {
			t.Fatalf("S7 recovered entry effective = %q, want gptload", got)
		}
	})
}

// S8 presentation: missing channel-health config or ticker off is expected
// no-data -> neutral text "provider 探针未注入", no Error/red; only real
// all-down failure is red.
func TestProviderBadgeRedS8PresentationNoDataNeutral(t *testing.T) {
	cases := []struct {
		name string
		edit func(*ProviderEvidence)
	}{
		{"config-not-injected", func(ev *ProviderEvidence) { ev.Injected = false }},
		{"ticker-off", func(ev *ProviderEvidence) {
			ev.Injected = true
			ev.TickerEnabled = false
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ev := redBadgeFreshEvidence()
			ev.Effective = ""
			ev.Primary = ""
			tc.edit(&ev)
			b := BuildProviderBadge(ev)
			if b.Status != "no_data" || b.Tone != "neutral" || b.Red {
				t.Fatalf("S8 no-data badge = %+v, want no_data/neutral/red=false", b)
			}
			if !strings.Contains(b.Text, "provider 探针未注入") {
				t.Fatalf("S8 no-data badge text = %q, want provider 探针未注入", b.Text)
			}
			if strings.Contains(b.Text, "Error") || strings.Contains(b.Text, "失败") || strings.Contains(b.Text, "全挂") {
				t.Fatalf("S8 no-data badge must not render Error/red failure: %q", b.Text)
			}
			entry := ProviderEnvelopeEntry(ev)
			if got := redBadgeStatus(t, entry); got != "no_data" {
				t.Fatalf("S8 no-data entry status = %q, want no_data", got)
			}
			if noData, _ := entry["no_data"].(bool); !noData {
				t.Fatalf("S8 no-data entry no_data = false: %v", entry)
			}
			if red, _ := entry["red"].(bool); red {
				t.Fatalf("S8 no-data entry must not be red: %v", entry)
			}
			html := ProviderBadgeHTML(ev)
			if !strings.Contains(html, "provider 探针未注入") {
				t.Fatalf("S8 no-data HTML missing neutral copy: %q", html)
			}
			lower := strings.ToLower(html)
			if strings.Contains(lower, "error") || strings.Contains(lower, "bad") {
				t.Fatalf("S8 no-data HTML must not render Error red class: %q", html)
			}
		})
	}

	// True all-down still renders red so no_data and real failure stay distinct.
	ev := redBadgeFreshEvidence()
	ev.AllDown = true
	ev.Effective = ""
	allDown := BuildProviderBadge(ev)
	noDataEv := redBadgeFreshEvidence()
	noDataEv.Injected = false
	noData := BuildProviderBadge(noDataEv)
	if !allDown.Red || noData.Red {
		t.Fatalf("S8 true all-down red=%v vs no-data red=%v; want true/false", allDown.Red, noData.Red)
	}
}
