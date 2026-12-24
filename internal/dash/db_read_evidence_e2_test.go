package dash

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// E2 fail-first: a single green frame must never flip applied. The old gate
// (enable + hard date 2026-12-28 + single-frame evidence) applied here.
func TestE2SingleGreenFrameDoesNotApply(t *testing.T) {
	dir := t.TempDir()
	markerPath := filepath.Join(dir, "dash-db-read-applied.json")
	ledgerPath := filepath.Join(dir, "dash-db-read-shadow.jsonl")
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	t.Setenv(DashDBReadResidualAllowEnv, "")
	// Even with the old fake-date override at/after the review date, one
	// frame is not continuous evidence.
	t.Setenv("DASH_DB_READ_NOW_DATE", "2026-12-28")
	col := &Collector{cfg: Config{
		DashDBReadEnable: true, DBReadMarkerPath: markerPath,
		DBReadShadowLedgerPath: ledgerPath,
	}}
	rep := greenShadowReportForTest()
	rep.GeneratedAtMS = time.Now().UnixMilli()
	rep.LegacySource = DBReadShadowLegacySource
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("single green frame applied without continuous ledger evidence")
	}
	if marker, err := readDBReadAppliedMarker(markerPath); err == nil && marker.Applied {
		t.Fatalf("marker applied=true on single frame: %+v", marker)
	}
}

// E2 fail-first: continuous evidence must not be blocked by the hard date
// gate. 40 green ledger frames over 40 minutes + green current frame,
// enable on, calendar before 2026-12-28: must apply.
func TestE2ContinuousEvidenceAppliesBeforeReviewDate(t *testing.T) {
	dir := t.TempDir()
	markerPath := filepath.Join(dir, "dash-db-read-applied.json")
	ledgerPath := filepath.Join(dir, "dash-db-read-shadow.jsonl")
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	t.Setenv(DashDBReadResidualAllowEnv, "")
	t.Setenv("DASH_DB_READ_NOW_DATE", "2026-12-24") // before old review date
	base := time.Now().Add(-41 * time.Minute).UnixMilli()
	seedGreenShadowLedger(t, ledgerPath, base, 40, time.Minute)
	col := &Collector{cfg: Config{
		DashDBReadEnable: true, DBReadMarkerPath: markerPath,
		DBReadShadowLedgerPath: ledgerPath,
	}}
	rep := greenShadowReportForTest()
	rep.GeneratedAtMS = base + int64(40*time.Minute/time.Millisecond)
	rep.LegacySource = DBReadShadowLegacySource
	col.applyDBReadCutoverState(rep)
	if !rep.Applied {
		marker, _ := readDBReadAppliedMarker(markerPath)
		t.Fatalf("continuous evidence blocked (date gate?): marker=%+v", marker)
	}
}

// seedGreenShadowLedger appends n green frames starting at baseMS, step apart.
func seedGreenShadowLedger(t *testing.T, ledgerPath string, baseMS int64, n int, step time.Duration) {
	t.Helper()
	for i := 0; i < n; i++ {
		rep := greenShadowReportForTest()
		rep.GeneratedAtMS = baseMS + int64(time.Duration(i)*step/time.Millisecond)
		rep.LegacySource = DBReadShadowLegacySource
		if err := appendDBReadShadowLedger(ledgerPath, rep); err != nil {
			t.Fatal(err)
		}
	}
}

func e2Collector(t *testing.T, dir string) (*Collector, string, string) {
	t.Helper()
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	t.Setenv(DashDBReadResidualAllowEnv, "")
	markerPath := filepath.Join(dir, "dash-db-read-applied.json")
	ledgerPath := filepath.Join(dir, "dash-db-read-shadow.jsonl")
	return &Collector{cfg: Config{
		DashDBReadEnable: true, DBReadMarkerPath: markerPath,
		DBReadShadowLedgerPath: ledgerPath,
	}}, markerPath, ledgerPath
}

func e2GreenAt(ms int64) *DBReadShadowReport {
	rep := greenShadowReportForTest()
	rep.GeneratedAtMS = ms
	rep.LegacySource = DBReadShadowLegacySource
	return rep
}

// Smoke: N-1 frames do not flip, N frames flip. Frames are 61s apart so
// 29 ledger frames + current = 30 frames spanning 29*61s = 1769s < 1800s:
// span gate blocks. One more frame: 31 frames spanning 1830s: flips.
// Also exact frame-count boundary at wide spacing is covered below.
func TestE2EvidenceBoundaryFramesAndSpan(t *testing.T) {
	base := time.Now().Add(-2 * time.Hour).UnixMilli()
	step := 61 * time.Second

	// 28 ledger + current = 29 frames (<30), span 28*61=1708s: no flip.
	col, _, ledger := e2Collector(t, t.TempDir())
	seedGreenShadowLedger(t, ledger, base, 28, step)
	rep := e2GreenAt(base + int64(28*step/time.Millisecond))
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("29 frames applied, want blocked")
	}

	// 29 ledger + current = 30 frames but span 1769s < 1800s: no flip.
	col, marker, ledger := e2Collector(t, t.TempDir())
	seedGreenShadowLedger(t, ledger, base, 29, step)
	rep = e2GreenAt(base + int64(29*step/time.Millisecond))
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("30 frames spanning <30min applied, want blocked")
	}
	if m, err := readDBReadAppliedMarker(marker); err == nil && !strings.HasPrefix(m.Reason, "evidence_") {
		t.Fatalf("marker reason=%q want evidence_*", m.Reason)
	}

	// 30 ledger + current = 31 frames, span 1830s >= 1800s: flips.
	col, marker, ledger = e2Collector(t, t.TempDir())
	seedGreenShadowLedger(t, ledger, base, 30, step)
	rep = e2GreenAt(base + int64(30*step/time.Millisecond))
	col.applyDBReadCutoverState(rep)
	if !rep.Applied {
		m, _ := readDBReadAppliedMarker(marker)
		t.Fatalf("31 frames/1830s did not apply: marker=%+v", m)
	}
	if m, err := readDBReadAppliedMarker(marker); err != nil || !m.Applied ||
		!strings.HasPrefix(m.Reason, "enabled_evidence_") {
		t.Fatalf("marker=%+v err=%v want enabled_evidence_*", m, err)
	}
}

// Smoke: one UNKNOWN frame in the middle breaks the streak; only the
// suffix after it counts.
func TestE2UnknownFrameBreaksStreak(t *testing.T) {
	base := time.Now().Add(-2 * time.Hour).UnixMilli()
	step := time.Minute
	col, _, ledger := e2Collector(t, t.TempDir())
	seedGreenShadowLedger(t, ledger, base, 20, step)
	bad := e2GreenAt(base + int64(20*step/time.Millisecond))
	bad.Status = DBReadShadowStatusUnknown
	bad.Freshness.Status = DBReadShadowStatusUnknown
	bad.Pools[0].Status = DBReadShadowStatusUnknown
	bad.Pools[0].Metrics = map[string]DBReadShadowMetric{
		"sessions": {Status: DBReadShadowStatusUnknown, Detail: "db sessions unobserved"},
	}
	if err := appendDBReadShadowLedger(ledger, bad); err != nil {
		t.Fatal(err)
	}
	seedGreenShadowLedger(t, ledger, base+int64(21*step/time.Millisecond), 20, step)
	rep := e2GreenAt(base + int64(41*step/time.Millisecond))
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("UNKNOWN frame inside window did not break streak (suffix=21 frames)")
	}
}

// A gap >5min between frames is not continuous evidence, however many
// green frames surround it.
func TestE2GapBreaksStreak(t *testing.T) {
	base := time.Now().Add(-3 * time.Hour).UnixMilli()
	col, _, ledger := e2Collector(t, t.TempDir())
	seedGreenShadowLedger(t, ledger, base, 20, time.Minute)
	// 10-minute hole, then 20 more green frames + current.
	seedGreenShadowLedger(t, ledger, base+int64(30*time.Minute/time.Millisecond), 20, time.Minute)
	rep := e2GreenAt(base + int64(50*time.Minute/time.Millisecond))
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("10min gap did not break streak")
	}
}

// Named residuals may persist across the whole window when allowlisted
// with detail; the same window without the allowlist must not flip.
func TestE2NamedResidualAcrossWindow(t *testing.T) {
	base := time.Now().Add(-2 * time.Hour).UnixMilli()
	mutate := func(r *DBReadShadowReport) {
		r.Pools[0].Status = DBReadShadowStatusDiff
		r.Pools[0].Metrics = map[string]DBReadShadowMetric{
			"components_online": {Status: DBReadShadowStatusDiff, Detail: "provider health not ingested"},
		}
		r.Status = DBReadShadowStatusDiff
	}
	seed := func(t *testing.T, ledger string) {
		for i := 0; i < 35; i++ {
			rep := e2GreenAt(base + int64(time.Duration(i)*time.Minute/time.Millisecond))
			mutate(rep)
			if err := appendDBReadShadowLedger(ledger, rep); err != nil {
				t.Fatal(err)
			}
		}
	}
	col, _, ledger := e2Collector(t, t.TempDir())
	seed(t, ledger)
	rep := e2GreenAt(base + int64(35*time.Minute/time.Millisecond))
	mutate(rep)
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("unnamed residual across window applied")
	}

	col, _, ledger = e2Collector(t, t.TempDir())
	t.Setenv(DashDBReadResidualAllowEnv, "colab/components_online")
	seed(t, ledger)
	rep = e2GreenAt(base + int64(35*time.Minute/time.Millisecond))
	mutate(rep)
	col.applyDBReadCutoverState(rep)
	if !rep.Applied {
		t.Fatal("allowlisted named residual across window did not apply")
	}
}

// Post-cutover: legacy side is DB-derived (self-compare). The report must
// say so, applied must not oscillate off merely because metric match is
// now circular, and a freshness failure must revert applied.
func TestE2PostCutoverSelfCompareLabelledAndFreshnessReverts(t *testing.T) {
	base := time.Now().Add(-2 * time.Hour).UnixMilli()
	col, marker, ledger := e2Collector(t, t.TempDir())
	seedGreenShadowLedger(t, ledger, base, 35, time.Minute)
	rep := e2GreenAt(base + int64(35*time.Minute/time.Millisecond))
	col.applyDBReadCutoverState(rep)
	if !rep.Applied {
		t.Fatal("setup: evidence window did not apply")
	}
	// Next frame: overview now comes from bridge.db itself.
	self := e2GreenAt(base + int64(36*time.Minute/time.Millisecond))
	self.LegacySource = DBReadShadowDBSource
	col.applyDBReadCutoverState(self)
	if !self.Applied {
		t.Fatal("applied oscillated off on first self-compare frame")
	}
	if self.CompareMode != "post_cutover_freshness_only" {
		t.Fatalf("compare_mode=%q want post_cutover_freshness_only", self.CompareMode)
	}
	if !strings.Contains(self.LegacySource, "bridge.db") {
		t.Fatalf("legacy_source=%q must expose DB-derived side", self.LegacySource)
	}
	// Freshness regression reverts.
	stale := e2GreenAt(base + int64(37*time.Minute/time.Millisecond))
	stale.LegacySource = DBReadShadowDBSource
	stale.Freshness.Status = "stale"
	col.applyDBReadCutoverState(stale)
	if stale.Applied {
		t.Fatal("stale freshness post-cutover kept applied=true")
	}
	if m, err := readDBReadAppliedMarker(marker); err != nil || m.Applied {
		t.Fatalf("marker=%+v err=%v want applied=false after freshness revert", m, err)
	}
}

// Self-compare frames must never count as pre-cutover evidence: a ledger
// full of bridge.db-vs-bridge.db frames cannot flip the switch.
func TestE2SelfCompareFramesAreNotEvidence(t *testing.T) {
	base := time.Now().Add(-2 * time.Hour).UnixMilli()
	col, _, ledger := e2Collector(t, t.TempDir())
	for i := 0; i < 35; i++ {
		rep := e2GreenAt(base + int64(time.Duration(i)*time.Minute/time.Millisecond))
		rep.LegacySource = DBReadShadowDBSource
		if err := appendDBReadShadowLedger(ledger, rep); err != nil {
			t.Fatal(err)
		}
	}
	rep := e2GreenAt(base + int64(35*time.Minute/time.Millisecond))
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("self-compare ledger frames counted as cutover evidence")
	}
}

// Missing ledger path fails closed even with enable on.
func TestE2NoLedgerPathFailsClosed(t *testing.T) {
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	t.Setenv(DashDBReadResidualAllowEnv, "")
	col := &Collector{cfg: Config{
		DashDBReadEnable: true,
		DBReadMarkerPath: filepath.Join(t.TempDir(), "marker.json"),
	}}
	rep := e2GreenAt(time.Now().UnixMilli())
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("applied without any shadow ledger configured")
	}
	if _, err := os.Stat(col.cfg.DBReadMarkerPath); err == nil {
		if m, _ := readDBReadAppliedMarker(col.cfg.DBReadMarkerPath); m.Applied {
			t.Fatalf("marker applied without ledger: %+v", m)
		}
	}
}
