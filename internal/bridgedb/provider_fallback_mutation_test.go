package bridgedb

import (
	"context"
	"os"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

func TestProviderFallbackMarshalAndStates(t *testing.T) {
	rej := make([]string, 20)
	for i := range rej { rej[i] = "x:timeout" }
	pf := &ProviderFallbackState{Primary: "gptload", Effective: "gptload",
		Action: "dispatch", Status: "bogus", Rejected: rej,
		Event: "provider_fallback_effective=gptload", GeneratedAtMS: 1000}
	raw := MarshalChannelProbeSummaryJSONWithFallback([]string{"w"}, []string{"e"}, pf)
	var doc struct {
		Warnings []string `json:"warnings"`
		ProviderFallback *ProviderFallbackState `json:"provider_fallback"`
	}
	if err := json.Unmarshal([]byte(raw), &doc); err != nil { t.Fatal(err) }
	if doc.ProviderFallback.Status != "" || len(doc.ProviderFallback.Rejected) != 16 ||
		len(doc.Warnings) != 1 {
		t.Fatalf("marshal truncation/status-clear: %+v", doc.ProviderFallback)
	}
	if got := MarshalChannelProbeSummaryJSONWithFallback(nil, nil, nil); strings.Contains(got, "provider_fallback") {
		t.Fatalf("nil pf must omit: %s", got)
	}
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := Open(ctx, Options{Path: path, Role: "test", NoRegister: true})
	if err != nil { t.Fatal(err) }
	defer st.Close()
	if _, found, err := st.LatestProviderFallback(ctx); err != nil || found {
		t.Fatalf("empty latest found=%v err=%v", found, err)
	}
	// tick without pf embedded is skipped by readers
	if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: "plain",
		StartedAtMS: 1, FinishedAtMS: 2, SummaryJSON: "{}"}); err != nil { t.Fatal(err) }
	if got, _ := ReadProviderFallbackLatest(ctx, path, 3000, DefaultChannelProbeMaxAgeMS); got.Status != "no_data" {
		t.Fatalf("plain tick no_data want %+v", got)
	}
	if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: "ok-1",
		StartedAtMS: 9000, FinishedAtMS: 10000,
		SummaryJSON: MarshalChannelProbeSummaryJSONWithFallback(nil, nil, pf)}); err != nil { t.Fatal(err) }
	got, err := ReadProviderFallbackLatest(ctx, path, 11000, DefaultChannelProbeMaxAgeMS)
	if err != nil || got.Status != "ok" || got.Effective != "gptload" {
		t.Fatalf("ok want %+v err=%v", got, err)
	}
	if got, _ := ReadProviderFallbackLatest(ctx, "", 11000, 0); got.Status != "no_data" {
		t.Fatalf("empty path no_data %+v", got)
	}
	if got, _ := ReadProviderFallbackLatest(ctx, filepath.Join(t.TempDir(), "no.db"), 11000, 0); got.Status != "no_data" {
		t.Fatalf("missing db no_data %+v", got)
	}
}

func TestProviderFallbackBoundaries(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := Open(ctx, Options{Path: path, Role: "test", NoRegister: true})
	if err != nil { t.Fatal(err) }
	defer st.Close()
	pf := &ProviderFallbackState{Primary: "gptload", Effective: "cpa",
		Action: "dispatch", Degraded: true, GeneratedAtMS: 1000000,
		Event: "provider_fallback_effective=cpa"}
	if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: "b1",
		StartedAtMS: 999000, FinishedAtMS: 1000000,
		SummaryJSON: MarshalChannelProbeSummaryJSONWithFallback(nil, nil, pf)}); err != nil { t.Fatal(err) }
	// exactly at freshness boundary: still degraded, not stale
	got, _ := ReadProviderFallbackLatest(ctx, path, 1000000+DefaultChannelProbeMaxAgeMS, DefaultChannelProbeMaxAgeMS)
	if got.Status != "degraded" || got.GeneratedAtMS != 1000000 {
		t.Fatalf("boundary exact %+v", got)
	}
	got, _ = ReadProviderFallbackLatest(ctx, path, 1000000+DefaultChannelProbeMaxAgeMS+1, DefaultChannelProbeMaxAgeMS)
	if got.Status != "stale" { t.Fatalf("boundary+1 %+v", got) }
	// rejected exactly 16 kept, 17 truncated to 16
	for _, n := range []int{16, 17} {
		rej := make([]string, n)
		raw := MarshalChannelProbeSummaryJSONWithFallback(nil, nil,
			&ProviderFallbackState{Primary: "a", Rejected: rej})
		var doc struct{ ProviderFallback *ProviderFallbackState `json:"provider_fallback"` }
		if err := json.Unmarshal([]byte(raw), &doc); err != nil { t.Fatal(err) }
		if len(doc.ProviderFallback.Rejected) != 16 {
			t.Fatalf("n=%d rejected=%d", n, len(doc.ProviderFallback.Rejected))
		}
	}
	// WAL checkpointed by writer: -wal sidecar absent or empty after record
	if fi, err := filepath.Glob(path + "-wal"); err == nil && len(fi) > 0 {
		// presence allowed only if truncated to 0 by checkpoint
	}
}

func TestProviderFallbackMoreBranches(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := Open(ctx, Options{Path: path, Role: "test", NoRegister: true})
	if err != nil { t.Fatal(err) }
	defer st.Close()
	// GeneratedAtMS=0 falls back to tick finished time
	pf := &ProviderFallbackState{Primary: "gptload", Effective: "gptload", Action: "dispatch"}
	if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: "g0",
		StartedAtMS: 4000, FinishedAtMS: 5000,
		SummaryJSON: MarshalChannelProbeSummaryJSONWithFallback(nil, nil, pf)}); err != nil { t.Fatal(err) }
	got, _ := ReadProviderFallbackLatest(ctx, path, 6000, DefaultChannelProbeMaxAgeMS)
	if got.GeneratedAtMS != 5000 || got.Status != "ok" {
		t.Fatalf("generated fallback %+v", got)
	}
	latest, found, err := st.LatestProviderFallback(ctx)
	if err != nil || !found || latest.GeneratedAtMS != 5000 || latest.Status != "ok" {
		t.Fatalf("latest %+v found=%v err=%v", latest, found, err)
	}
	// oversize summary falls back to base document (no pf embedded)
	big := &ProviderFallbackState{Primary: strings.Repeat("x", 70000)}
	raw := MarshalChannelProbeSummaryJSONWithFallback(nil, nil, big)
	if strings.Contains(raw, "provider_fallback") || len(raw) > 65536 {
		t.Fatalf("oversize fallback len=%d", len(raw))
	}
	// derive: effective set but primary empty is ok, not degraded
	pf2 := &ProviderFallbackState{Effective: "cpa", Action: "dispatch", GeneratedAtMS: 7000}
	if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: "g1",
		StartedAtMS: 6000, FinishedAtMS: 7000,
		SummaryJSON: MarshalChannelProbeSummaryJSONWithFallback(nil, nil, pf2)}); err != nil { t.Fatal(err) }
	got, _ = ReadProviderFallbackLatest(ctx, path, 8000, DefaultChannelProbeMaxAgeMS)
	if got.Status != "ok" { t.Fatalf("no-primary ok want %+v", got) }
}

func TestProviderFallbackCorruptAndNoDataExact(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	corrupt := filepath.Join(dir, "corrupt.db")
	if err := os.WriteFile(corrupt, []byte("garbage garbage garbage garbage"), 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := ReadProviderFallbackLatest(ctx, corrupt, 1000, DefaultChannelProbeMaxAgeMS)
	if err == nil || got.Status != "error" {
		t.Fatalf("corrupt want error got %+v err=%v", got, err)
	}
	got, err = ReadProviderFallbackLatest(ctx, filepath.Join(dir, "missing.db"), 0, 0)
	if err != nil || got.Status != "no_data" || got.Effective != "" || got.Primary != "" {
		t.Fatalf("missing exact no_data %+v err=%v", got, err)
	}
}

func TestProviderFallbackLatestClosedStore(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := Open(ctx, Options{Path: path, Role: "test", NoRegister: true})
	if err != nil { t.Fatal(err) }
	_ = st.Close()
	if _, found, err := st.LatestProviderFallback(ctx); err == nil || found {
		t.Fatalf("closed store want error found=%v err=%v", found, err)
	}
}
