package dash

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func seedPF(t *testing.T, pf *bridgedb.ProviderFallbackState, finishedMS int64) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := bridgedb.Open(context.Background(), bridgedb.Options{Path: path, Role: "test", NoRegister: true})
	if err != nil { t.Fatal(err) }
	defer st.Close()
	if err := st.RecordChannelProbeTick(context.Background(), bridgedb.ChannelProbeTick{
		TickID: "pf", StartedAtMS: finishedMS - 1000, FinishedAtMS: finishedMS,
		SummaryJSON: bridgedb.MarshalChannelProbeSummaryJSONWithFallback(nil, nil, pf)}); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestProviderFallbackEnvelopeAllStates(t *testing.T) {
	now := time.Now().Unix()
	nowMS := now * 1000
	cases := []struct {
		pf     *bridgedb.ProviderFallbackState
		fin    int64
		status string
		detail string
	}{
		{&bridgedb.ProviderFallbackState{Primary: "gptload", Effective: "gptload", Action: "dispatch", GeneratedAtMS: nowMS}, nowMS, DataSourceStatusOK, "生效 provider=gptload"},
		{&bridgedb.ProviderFallbackState{Primary: "gptload", Effective: "cpa", Action: "dispatch", Degraded: true, GeneratedAtMS: nowMS}, nowMS, DataSourceStatusDegraded, "fallback 生效 provider=cpa"},
		{&bridgedb.ProviderFallbackState{Primary: "gptload", Action: "no_dispatch", Alert: true, GeneratedAtMS: nowMS}, nowMS, DataSourceStatusError, "全挂"},
		{&bridgedb.ProviderFallbackState{Primary: "gptload", Effective: "cpa", Action: "dispatch", GeneratedAtMS: nowMS - 600000}, nowMS - 600000, DataSourceStatusStale, "UNKNOWN"},
	}
	for i, c := range cases {
		env := providerFallbackEnvelope(seedPF(t, c.pf, c.fin), now)
		if env.Status != c.status || !strings.Contains(env.Detail, c.detail) {
			t.Fatalf("case %d want %s/%s got %+v", i, c.status, c.detail, env)
		}
		if c.status == DataSourceStatusError && env.Error == "" {
			t.Fatalf("case %d all_down must carry error", i)
		}
		if c.status != DataSourceStatusError && env.Error != "" {
			t.Fatalf("case %d non-error must not carry error: %+v", i, env)
		}
	}
}

func TestProviderFallbackEnvelopeExactAge(t *testing.T) {
	now := time.Now().Unix()
	pf := &bridgedb.ProviderFallbackState{Primary: "gptload", Effective: "gptload",
		Action: "dispatch", GeneratedAtMS: now * 1000}
	env := providerFallbackEnvelope(seedPF(t, pf, now*1000), now)
	if env.UpdatedAt != now || env.AgeS == nil || *env.AgeS != 0 {
		t.Fatalf("exact updated/age want %d/0 got %+v age=%v", now, env, env.AgeS)
	}
	if !env.Expected || !env.Observed || env.Label == "" || env.Scope == "" {
		t.Fatalf("envelope fields %+v", env)
	}
	// 60s old: age exactly 60
	pf2 := &bridgedb.ProviderFallbackState{Primary: "gptload", Effective: "cpa",
		Action: "dispatch", GeneratedAtMS: (now - 60) * 1000}
	env = providerFallbackEnvelope(seedPF(t, pf2, (now-60)*1000), now)
	if env.UpdatedAt != now-60 || env.AgeS == nil || *env.AgeS != 60 {
		t.Fatalf("age60 want got %+v", env)
	}
}

func TestProviderFallbackEnvelopeCorruptDB(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bridge.db")
	if err := os.WriteFile(path, []byte("not sqlite at all, garbage garbage garbage"), 0o644); err != nil {
		t.Fatal(err)
	}
	env := providerFallbackEnvelope(path, time.Now().Unix())
	if env.Status != DataSourceStatusError || env.Error == "" {
		t.Fatalf("corrupt db error envelope want %+v", env)
	}
}

func TestBuildDataSourcesIncludesProviderFallback(t *testing.T) {
	now := time.Now().Unix()
	pf := &bridgedb.ProviderFallbackState{Primary: "gptload", Effective: "cpa",
		Action: "dispatch", Degraded: true, GeneratedAtMS: now * 1000}
	c := &Collector{cfg: Config{BridgeDBPath: seedPF(t, pf, now*1000)}}
	envs := c.buildDataSources(&Snapshot{}, nil, nil, nil, nil, 0, now, nil)
	found := false
	for _, e := range envs {
		if e.Source == "provider_fallback" {
			found = true
			if e.Status != DataSourceStatusDegraded {
				t.Fatalf("wiring status %+v", e)
			}
		}
	}
	if !found { t.Fatalf("provider_fallback missing from buildDataSources: %+v", envs) }
}

func TestProviderFallbackEnvelopeNoDataExact(t *testing.T) {
	env := providerFallbackEnvelope(filepath.Join(t.TempDir(), "missing.db"), time.Now().Unix())
	if env.Status != DataSourceStatusNoData || env.Observed || !env.Expected ||
		env.Error != "" || env.UpdatedAt != 0 || env.AgeS != nil ||
		!strings.Contains(env.Detail, "未注入") {
		t.Fatalf("no_data exact %+v", env)
	}
	env = providerFallbackEnvelope("", time.Now().Unix())
	if env.Status != DataSourceStatusNoData || env.Error != "" {
		t.Fatalf("empty path no_data %+v", env)
	}
}
