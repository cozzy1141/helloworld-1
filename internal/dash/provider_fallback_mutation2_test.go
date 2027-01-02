package dash

import (
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// S6/S8 exact envelope fields per state, including age arithmetic and the
// 300s freshness boundary (==300 fresh, 301 stale).
func TestProviderFallbackEnvelopeExactFieldsAndBoundary(t *testing.T) {
	now := time.Now().Unix()
	mk := func(primary, effective, action string, finMS int64) DataSourceEnvelope {
		pf := &bridgedb.ProviderFallbackState{Primary: primary, Effective: effective,
			Action: action, GeneratedAtMS: finMS}
		return providerFallbackEnvelope(seedPF(t, pf, finMS), now)
	}
	env := mk("gptload", "gptload", "dispatch", now*1000)
	if env.Source != "provider_fallback" || env.Label != "生效 provider" ||
		env.Status != DataSourceStatusOK || !env.Expected || !env.Observed ||
		env.Error != "" || env.UpdatedAt != now || env.AgeS == nil || *env.AgeS != 0 ||
		!strings.Contains(env.Detail, "生效 provider=gptload") ||
		!strings.Contains(env.Scope, "provider_fallback") {
		t.Fatalf("ok exact %+v", env)
	}
	// GeneratedAtMS sub-second remainder floors to seconds.
	env = mk("gptload", "gptload", "dispatch", now*1000+999)
	if env.UpdatedAt != now || env.AgeS == nil || *env.AgeS != 0 || env.Status != DataSourceStatusOK {
		t.Fatalf("sub-second floor %+v", env)
	}
	// Exactly 300s old: still fresh degraded with age exactly 300.
	env = mk("gptload", "cpa", "dispatch", (now-300)*1000)
	if env.Status != DataSourceStatusDegraded || env.UpdatedAt != now-300 ||
		env.AgeS == nil || *env.AgeS != 300 || env.Error != "" ||
		!strings.Contains(env.Detail, "fallback 生效 provider=cpa") ||
		!strings.Contains(env.Detail, "gptload") {
		t.Fatalf("300s boundary degraded %+v", env)
	}
	// 301s old: stale UNKNOWN, age exactly 301, no error, still observed.
	env = mk("gptload", "cpa", "dispatch", (now-301)*1000)
	if env.Status != DataSourceStatusStale || env.UpdatedAt != now-301 ||
		env.AgeS == nil || *env.AgeS != 301 || env.Error != "" || !env.Observed ||
		!strings.Contains(env.Detail, "UNKNOWN") {
		t.Fatalf("301s stale %+v", env)
	}
	// All-down: error status carries primary + literal, updated/age exact.
	env = mk("gptload", "", "no_dispatch", (now-10)*1000)
	if env.Status != DataSourceStatusError || env.UpdatedAt != now-10 ||
		env.AgeS == nil || *env.AgeS != 10 || !env.Observed ||
		!strings.Contains(env.Error, "gptload") ||
		!strings.Contains(env.Error, "provider_all_down=1") {
		t.Fatalf("all_down exact %+v", env)
	}
}
