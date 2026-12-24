package dynconc

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/telemetry"
)

// recordingApplier is the consumer seam: RunTick must really call it when
// applied=true and must never call it in shadow.
type recordingApplier struct {
	calls   int
	target  int
	hardMax int
	mark    int
	err     error
}

func (a *recordingApplier) ApplySlotTarget(_ context.Context, target, hardMax, watermark int, _ Decision) error {
	a.calls++
	a.target, a.hardMax, a.mark = target, hardMax, watermark
	return a.err
}

func appliedFixture(t *testing.T, pol Policy, stateTarget int) (*Collector, context.Context) {
	t.Helper()
	ctx := context.Background()
	db := testStore(t)
	now := time.Now().Truncate(time.Second)
	nowMS := now.UnixMilli()
	if err := insertQueueFixture(ctx, db, 30, false, nowMS); err != nil {
		t.Fatal(err)
	}
	snap := telemetry.NewMeasured("exec-a", nowMS, 8192, true, 4096, true, 0.2, true, 2, true)
	if _, err := db.UpsertExecutorTelemetry(ctx, snap, nowMS); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	mem, la := controlFiles(t, dir, 4096, 0.2)
	if stateTarget > 0 {
		if err := SaveState(ctx, db, State{Target: stateTarget}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := SavePolicy(ctx, db, pol); err != nil {
		t.Fatal(err)
	}
	return &Collector{
		DB: db, Now: func() time.Time { return now },
		MeminfoPath: mem, LoadavgPath: la, DFPath: dir,
	}, ctx
}

// The applied switch must be reachable three ways (JSON applied, JSON
// shadow=false, -set) and must round-trip bridge.db; default stays shadow.
func TestAppliedSwitchReachableAndRoundTrips(t *testing.T) {
	if d := DefaultPolicy(); d.Applied || !d.Shadow {
		t.Fatalf("default applied=%v shadow=%v, want shadow default", d.Applied, d.Shadow)
	}
	for _, raw := range []string{`{"applied":true}`, `{"shadow":false}`} {
		p, err := ParsePolicyJSON([]byte(raw))
		if err != nil || !p.Applied || p.Shadow {
			t.Fatalf("ParsePolicyJSON(%s) = %+v err=%v, want applied", raw, p, err)
		}
	}
	p, err := DefaultPolicy().ApplySettings([]string{"applied=true"})
	if err != nil || !p.Applied || p.Shadow {
		t.Fatalf("set applied=true = %+v err=%v", p, err)
	}
	p, err = p.ApplySettings([]string{"applied=false"})
	if err != nil || p.Applied || !p.Shadow {
		t.Fatalf("set applied=false = %+v err=%v, want back to shadow", p, err)
	}
	ctx := context.Background()
	db := testStore(t)
	on := DefaultPolicy()
	on.Applied = true
	if _, err := SavePolicy(ctx, db, on); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadPolicy(ctx, db)
	if err != nil || !loaded.Applied || loaded.Shadow || loaded.HardMax != 0 || loaded.UserMax != 0 {
		t.Fatalf("loaded = %+v err=%v, want applied with unlimited caps", loaded, err)
	}
}

// applied=true under heavy backlog: desired>18 is not truncated and the
// consumer really receives clamped-canary (canary reserve 1 never lent).
func TestRunTickAppliedWritesConsumerAbove18(t *testing.T) {
	pol := DefaultPolicy()
	pol.Applied = true
	col, ctx := appliedFixture(t, pol, 20)
	app := &recordingApplier{}
	col.Applier = app
	dec, _, _, err := RunTick(ctx, col.DB, col)
	if err != nil {
		t.Fatal(err)
	}
	if dec.Desired <= 18 || dec.Clamped != dec.Desired {
		t.Fatalf("desired=%d clamped=%d, want >18 untruncated", dec.Desired, dec.Clamped)
	}
	if dec.Mode != "enforce" || !dec.Applied || !HasReason(dec, ReasonApplied) {
		t.Fatalf("mode=%s applied=%v reasons=%s, want enforce+applied", dec.Mode, dec.Applied, reasons(dec))
	}
	if app.calls != 1 || app.target != dec.Clamped-dec.CanaryReserved || dec.CanaryReserved != 1 {
		t.Fatalf("applier calls=%d target=%d clamped=%d canary=%d, want one write of clamped-1",
			app.calls, app.target, dec.Clamped, dec.CanaryReserved)
	}
	if dec.AppliedTarget != app.target || app.hardMax != 0 {
		t.Fatalf("applied_target=%d written=%d hard_max=%d, want equal + unlimited", dec.AppliedTarget, app.target, app.hardMax)
	}
	ticks, err := col.DB.ListDynconcTicks(ctx, 1)
	if err != nil || len(ticks) != 1 || ticks[0].Mode != "enforce" {
		t.Fatalf("persisted tick = %+v err=%v, want mode=enforce row", ticks, err)
	}
}

// applied=false (shadow): decision recorded, consumer never touched.
func TestRunTickShadowNeverWritesConsumer(t *testing.T) {
	col, ctx := appliedFixture(t, DefaultPolicy(), 20)
	app := &recordingApplier{}
	col.Applier = app
	dec, _, _, err := RunTick(ctx, col.DB, col)
	if err != nil {
		t.Fatal(err)
	}
	if dec.Mode != "shadow" || dec.Applied || app.calls != 0 {
		t.Fatalf("mode=%s applied=%v applier_calls=%d, want shadow untouched", dec.Mode, dec.Applied, app.calls)
	}
}

// applied=true with no consumer wired, or a failing consumer, must fail
// loudly and never claim Applied.
func TestRunTickAppliedWithoutConsumerFailsLoud(t *testing.T) {
	pol := DefaultPolicy()
	pol.Applied = true
	col, ctx := appliedFixture(t, pol, 20)
	dec, _, _, err := RunTick(ctx, col.DB, col)
	if err == nil || dec.Applied || !HasReason(dec, ReasonApplyFailed) {
		t.Fatalf("no-consumer dec=%+v err=%v, want loud failure, not applied", dec, err)
	}
	col2, ctx2 := appliedFixture(t, pol, 20)
	col2.Applier = &recordingApplier{err: errors.New("queue db locked")}
	dec, _, _, err = RunTick(ctx2, col2.DB, col2)
	if err == nil || dec.Applied || !HasReason(dec, ReasonApplyFailed) {
		t.Fatalf("failing-consumer dec=%+v err=%v, want loud failure", dec, err)
	}
}

// Escape under applied writes the fixed 13 setpoint (minus canary), and
// clearing escape returns to AIMD control on the next tick.
func TestRunTickAppliedEscapeAndBack(t *testing.T) {
	pol := DefaultPolicy()
	pol.Applied = true
	pol.Escape = true
	col, ctx := appliedFixture(t, pol, 20)
	app := &recordingApplier{}
	col.Applier = app
	dec, _, _, err := RunTick(ctx, col.DB, col)
	if err != nil {
		t.Fatal(err)
	}
	if dec.Clamped != EscapeTarget || app.target != EscapeTarget-1 || !dec.Applied {
		t.Fatalf("escape clamped=%d written=%d applied=%v, want 13 -> 12 applied", dec.Clamped, app.target, dec.Applied)
	}
	pol.Escape = false
	if _, err := SavePolicy(ctx, col.DB, pol); err != nil {
		t.Fatal(err)
	}
	dec, _, _, err = RunTick(ctx, col.DB, col)
	if err != nil {
		t.Fatal(err)
	}
	if HasReason(dec, ReasonEscape) || dec.Clamped != EscapeTarget+1 {
		t.Fatalf("post-escape clamped=%d reasons=%s, want AIMD rise to 14", dec.Clamped, reasons(dec))
	}
}
