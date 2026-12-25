package dash

import (
	"context"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/telemetry"
)

// recordExecutorTelemetry mirrors one successful health probe into the unified
// DB on a best-effort basis. Health/JSON remains authoritative: open/write
// errors are swallowed (the lazy mirror open is attempted once), never
// changing probe success or card projection.
func (c *Collector) recordExecutorTelemetry(name string, snap telemetry.Snapshot, observedAt time.Time) {
	if c == nil || strings.TrimSpace(c.cfg.ExecutorTelemetryDBPath) == "" {
		return
	}
	snap = telemetry.Normalize(snap)
	snap.Backend = strings.TrimSpace(name)
	if snap.Backend == "" {
		return
	}
	c.telemetryDBOnce.Do(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		st, err := bridgedb.Open(ctx, bridgedb.Options{
			Path: c.cfg.ExecutorTelemetryDBPath, Role: "dash",
			Source: bridgedb.SourceBridge, Version: c.cfg.Version,
		})
		if err != nil {
			return
		}
		c.telemetryDB = st
	})
	if c.telemetryDB == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, _ = c.telemetryDB.UpsertExecutorTelemetry(ctx, snap, observedAt.UnixMilli())
}

// telemetryViewOf builds the read-only projection for a health response.
func telemetryViewOf(name string, h *telemetry.Snapshot, now time.Time) *telemetry.View {
	if h == nil {
		return nil
	}
	snap := telemetry.Normalize(*h)
	if strings.TrimSpace(name) != "" {
		snap.Backend = strings.TrimSpace(name)
	}
	v := telemetry.Evaluate(snap, now, telemetry.DefaultStaleAfter)
	return &v
}

// providerTelemetryView projects provider-status JSON into the read-only
// telemetry shape. updatedAtSec is the status file's Unix-second timestamp.
// The optional residual-frame fields (memTotalMB/memAvailMB/capturedAtMS/
// acpSessions) are nullable: nil means not reported (UNKNOWN, never a
// fabricated zero), while an explicit acp_sessions=0 is retained. Negative
// values and captured_at_ms<=0 are cleared to nil by telemetry.Normalize.
//
// Timestamp precedence: a valid captured_at_ms wins over the file's
// updated_at (even when updated_at is fresher — a fresh file must not wash
// out an expired capture). Only when captured_at_ms is missing/invalid does
// the view timestamp fall back to updated_at for staleness evaluation; if
// both are missing the projection is explicitly stale (missing_timestamp).
// Zero load/mem_pct are treated as absent because the provider JSON contract
// does not preserve field presence for them, avoiding a fabricated zero.
//
// Complete semantics (provider layer): all four residual fields present
// after Normalize AND load present (load>0, per the zero-as-absent rule
// above). The updated_at fallback timestamp does NOT count as captured
// presence. Complete is orthogonal to Stale: a field-complete but expired
// frame is Complete=true and Stale=true.
func providerTelemetryView(name string, updatedAtSec int64, load, memPct float64, memTotalMB, memAvailMB, capturedAtMS, acpSessions *int64, now time.Time) *telemetry.View {
	snap := telemetry.Snapshot{Backend: strings.TrimSpace(name), Source: telemetry.SourceProviderStatus}
	// Copy pointer values so the view never aliases the parsed status cache.
	for _, f := range []struct {
		dst **int64
		src *int64
	}{
		{&snap.MemTotalMB, memTotalMB},
		{&snap.MemAvailMB, memAvailMB},
		{&snap.CapturedAtMS, capturedAtMS},
		{&snap.ACPSessions, acpSessions},
	} {
		if f.src != nil {
			v := *f.src
			*f.dst = &v
		}
	}
	if load > 0 {
		v := load
		snap.Load1 = &v
	}
	snap = telemetry.Normalize(snap)
	// Producer contract is milliseconds; tolerate a seconds value from a
	// misconfigured producer rather than reading it as 1970 (permanently
	// stale). A capture far in the future is discarded: Evaluate clamps
	// negative age to zero, which would fake freshness.
	if snap.CapturedAtMS != nil && *snap.CapturedAtMS < 1_000_000_000_000 {
		ms := *snap.CapturedAtMS * 1000
		snap.CapturedAtMS = &ms
	}
	if snap.CapturedAtMS != nil && *snap.CapturedAtMS > now.Add(time.Minute).UnixMilli() {
		snap.CapturedAtMS = nil
	}
	// mem_total_mb=0 is a placeholder, not a measurement; avail above
	// total is inconsistent and dropped. avail=0 with total>0 is real.
	if snap.MemTotalMB != nil && *snap.MemTotalMB == 0 {
		snap.MemTotalMB = nil
	}
	if snap.MemTotalMB != nil && snap.MemAvailMB != nil && *snap.MemAvailMB > *snap.MemTotalMB {
		snap.MemAvailMB = nil
	}
	capturedPresent := snap.CapturedAtMS != nil
	if !capturedPresent && updatedAtSec > 0 {
		ms := updatedAtSec * 1000
		snap.CapturedAtMS = &ms
	}
	v := telemetry.Evaluate(snap, now, telemetry.DefaultStaleAfter)
	// Evaluate's Complete requires SourceMeasured, so it is always false
	// here. Override at the provider layer: Complete means "the provider
	// contract fields are all present", while Source stays
	// provider_status so provenance is never impersonated as measured.
	// Stale is left exactly as Evaluate derived it — field completeness
	// must not wash out expiry.
	v.Complete = capturedPresent &&
		v.MemTotalMB != nil && v.MemAvailMB != nil &&
		v.ACPSessions != nil && v.Load1 != nil
	if memPct > 0 {
		p := memPct
		v.MemPct = &p
	}
	return &v
}
