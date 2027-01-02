package bridgedb

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// S2/S3 exact branches: deriveStatus precedence and empty-field combos.
func TestProviderFallbackDeriveExactCombos(t *testing.T) {
	cases := []struct {
		pf     *ProviderFallbackState
		status string
	}{
		{&ProviderFallbackState{}, "no_data"},
		{&ProviderFallbackState{Action: "dispatch"}, "ok"},
		{&ProviderFallbackState{Effective: "cpa"}, "ok"},
		{&ProviderFallbackState{Primary: "gptload"}, "ok"},
		{&ProviderFallbackState{Primary: "gptload", Effective: "gptload", Action: "dispatch"}, "ok"},
		{&ProviderFallbackState{Primary: "gptload", Effective: "cpa", Action: "dispatch"}, "degraded"},
		{&ProviderFallbackState{Primary: "gptload", Effective: "cpa", Action: "no_dispatch"}, "all_down"},
		{&ProviderFallbackState{Action: "no_dispatch"}, "all_down"},
		{&ProviderFallbackState{Primary: "", Effective: "cpa", Action: "dispatch"}, "ok"},
		{&ProviderFallbackState{Primary: "gptload", Effective: "", Action: "dispatch"}, "ok"},
	}
	for i, c := range cases {
		if got := c.pf.deriveStatus(); got != c.status {
			t.Fatalf("case %d derive=%q want %q (%+v)", i, got, c.status, c.pf)
		}
	}
}

// Marshal must not mutate caller's state; warnings/errors exact passthrough.
func TestProviderFallbackMarshalNoCallerMutation(t *testing.T) {
	rej := make([]string, 20)
	for i := range rej {
		rej[i] = "r"
	}
	pf := &ProviderFallbackState{Primary: "gptload", Effective: "cpa", Action: "dispatch",
		Status: "bogus", Rejected: rej, Event: "provider_fallback_effective=cpa", GeneratedAtMS: 7}
	raw := MarshalChannelProbeSummaryJSONWithFallback([]string{"w1", "w2"}, []string{"e1"}, pf)
	if pf.Status != "bogus" || len(pf.Rejected) != 20 {
		t.Fatalf("caller mutated: %+v rej=%d", pf, len(pf.Rejected))
	}
	var doc struct {
		Warnings []string               `json:"warnings"`
		Errors   []string               `json:"errors"`
		PF       *ProviderFallbackState `json:"provider_fallback"`
	}
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Warnings) != 2 || doc.Warnings[0] != "w1" || doc.Warnings[1] != "w2" ||
		len(doc.Errors) != 1 || doc.Errors[0] != "e1" {
		t.Fatalf("warnings/errors passthrough %+v", doc)
	}
	if doc.PF == nil || doc.PF.Primary != "gptload" || doc.PF.Effective != "cpa" ||
		doc.PF.GeneratedAtMS != 7 || doc.PF.Event != "provider_fallback_effective=cpa" ||
		len(doc.PF.Rejected) != 16 || doc.PF.Status != "" {
		t.Fatalf("pf exact %+v", doc.PF)
	}
	// rejected 15 stays 15 (below cap, not padded/truncated)
	raw = MarshalChannelProbeSummaryJSONWithFallback(nil, nil,
		&ProviderFallbackState{Primary: "a", Rejected: make([]string, 15)})
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.PF.Rejected) != 15 {
		t.Fatalf("rejected15=%d", len(doc.PF.Rejected))
	}
}

// Scan window is exactly newest 32 ticks: pf at position 32 found, 33 not.
func TestProviderFallbackScanWindowExact32(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := Open(ctx, Options{Path: path, Role: "test", NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	pf := &ProviderFallbackState{Primary: "gptload", Effective: "cpa", Action: "dispatch",
		Event: "provider_fallback_effective=cpa", GeneratedAtMS: 1000}
	if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: "pf",
		StartedAtMS: 900, FinishedAtMS: 1000,
		SummaryJSON: MarshalChannelProbeSummaryJSONWithFallback(nil, nil, pf)}); err != nil {
		t.Fatal(err)
	}
	// WAL checkpointed on success: sidecar absent or zero bytes.
	if fi, err := os.Stat(path + "-wal"); err == nil && fi.Size() != 0 {
		t.Fatalf("wal not checkpointed size=%d", fi.Size())
	}
	for i := 0; i < 31; i++ {
		id := "plain-" + strings.Repeat("x", i+1)
		if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: id,
			StartedAtMS: int64(2000 + i), FinishedAtMS: int64(2000 + i),
			SummaryJSON: "{}"}); err != nil {
			t.Fatal(err)
		}
	}
	// pf is 32nd newest: still found.
	got, found, err := st.LatestProviderFallback(ctx)
	if err != nil || !found || got.Effective != "cpa" || got.Status != "degraded" {
		t.Fatalf("32nd newest found want %+v found=%v err=%v", got, found, err)
	}
	// One more plain tick pushes pf to 33rd: outside window.
	if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: "plain-last",
		StartedAtMS: 3000, FinishedAtMS: 3000, SummaryJSON: "{}"}); err != nil {
		t.Fatal(err)
	}
	if _, found, err := st.LatestProviderFallback(ctx); err != nil || found {
		t.Fatalf("33rd newest must not be found found=%v err=%v", found, err)
	}
	if got, _ := ReadProviderFallbackLatest(ctx, path, 3100, DefaultChannelProbeMaxAgeMS); got.Status != "no_data" {
		t.Fatalf("outside window no_data %+v", got)
	}
}

// Invalid/null pf summaries skipped; only GeneratedAtMS==0 falls back to
// finished, other values kept exactly even when != finished.
func TestProviderFallbackScanSkipsAndGeneratedExact(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := Open(ctx, Options{Path: path, Role: "test", NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	rec := func(id string, fin int64, summary string) {
		t.Helper()
		if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: id,
			StartedAtMS: fin - 1, FinishedAtMS: fin, SummaryJSON: summary}); err != nil {
			t.Fatal(err)
		}
	}
	rec("neg", 5000, MarshalChannelProbeSummaryJSONWithFallback(nil, nil,
		&ProviderFallbackState{Primary: "gptload", Effective: "gptload", Action: "dispatch", GeneratedAtMS: -5}))
	rec("bad", 6000, "{not json")
	rec("null", 7000, `{"provider_fallback":null}`)
	got, found, err := st.LatestProviderFallback(ctx)
	if err != nil || !found || got.GeneratedAtMS != -5 {
		t.Fatalf("skip bad/null, negative generated kept exact %+v found=%v err=%v", got, found, err)
	}
	rec("exact", 9000, MarshalChannelProbeSummaryJSONWithFallback(nil, nil,
		&ProviderFallbackState{Primary: "gptload", Effective: "cpa", Action: "dispatch", GeneratedAtMS: 1}))
	got, found, err = st.LatestProviderFallback(ctx)
	if err != nil || !found || got.GeneratedAtMS != 1 || got.Effective != "cpa" {
		t.Fatalf("generated=1 kept exact %+v found=%v err=%v", got, found, err)
	}
}

// Read defaults: maxAge<=0 uses default window; now<=0 uses wall clock;
// empty sqlite file (no table) is no_data; directory path is error.
func TestProviderFallbackReadDefaultsExact(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	empty := filepath.Join(dir, "empty.db")
	if err := os.WriteFile(empty, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if got, err := ReadProviderFallbackLatest(ctx, empty, 1000, 1000); err != nil || got.Status != "no_data" {
		t.Fatalf("no-table no_data %+v err=%v", got, err)
	}
	if got, err := ReadProviderFallbackLatest(ctx, dir, 1000, 1000); err != nil || got.Status != "no_data" {
		t.Fatalf("dir path no_data %+v err=%v", got, err)
	}
	// Valid sqlite without channel_probe_ticks table: no_data, not error.
	noTable := filepath.Join(dir, "notable.db")
	stNT, err := Open(ctx, Options{Path: noTable, Role: "test", NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := stNT.db.ExecContext(ctx, "DROP TABLE channel_probe_ticks"); err != nil {
		t.Fatal(err)
	}
	stNT.Close()
	if got, err := ReadProviderFallbackLatest(ctx, noTable, 1000, 1000); err != nil || got.Status != "no_data" {
		t.Fatalf("missing table no_data %+v err=%v", got, err)
	}
	path := filepath.Join(dir, "bridge.db")
	st, err := Open(ctx, Options{Path: path, Role: "test", NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	nowMS := time.Now().UnixMilli()
	pf := &ProviderFallbackState{Primary: "gptload", Effective: "cpa", Action: "dispatch",
		Event: "provider_fallback_effective=cpa", GeneratedAtMS: nowMS}
	if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: "now",
		StartedAtMS: nowMS - 1, FinishedAtMS: nowMS,
		SummaryJSON: MarshalChannelProbeSummaryJSONWithFallback(nil, nil, pf)}); err != nil {
		t.Fatal(err)
	}
	// now=0/maxAge=0 defaults: fresh tick is degraded, not stale/no_data.
	if got, err := ReadProviderFallbackLatest(ctx, path, 0, 0); err != nil || got.Status != "degraded" {
		t.Fatalf("defaults degraded %+v err=%v", got, err)
	}
	// negative maxAge also defaults (tick 1ms old still fresh).
	if got, _ := ReadProviderFallbackLatest(ctx, path, nowMS+1, -1); got.Status != "degraded" {
		t.Fatalf("negative maxAge default %+v", got)
	}
	// custom maxAge exact: age==maxAge fresh, age==maxAge+1 stale, stale
	// retains last effective/primary/event for labelling.
	if got, _ := ReadProviderFallbackLatest(ctx, path, nowMS+100, 100); got.Status != "degraded" {
		t.Fatalf("age==maxAge fresh %+v", got)
	}
	got, _ := ReadProviderFallbackLatest(ctx, path, nowMS+101, 100)
	if got.Status != "stale" || got.Effective != "cpa" || got.Primary != "gptload" ||
		got.Event != "provider_fallback_effective=cpa" {
		t.Fatalf("age==maxAge+1 stale exact %+v", got)
	}
}
