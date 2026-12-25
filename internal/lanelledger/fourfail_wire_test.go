package lanelledger

import (
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/fourfail"
)

func TestFourFailComputeFromRows(t *testing.T) {
	now := int64(1_767_000_000_000)
	rows := []ReconcileRow{
		{LaneID: "a", Class: "spawn_no_ext", LastActivityAt: now - 48*3600*1000},
		{LaneID: "b", Class: "silent_length", LastActivityAt: now - 3600*1000, Requeued: true},
		{LaneID: "c", Class: "terminal", LastActivityAt: now - 3600*1000},
	}
	rep := ComputeFourFail(rows, now, 24)
	if rep.Result.Overall != fourfail.Fail {
		t.Fatalf("overall=%s want FAIL", rep.Result.Overall)
	}
	if rep.Result.Classes[fourfail.FalseDone].Verdict != fourfail.Unknown ||
		rep.Result.Classes[fourfail.FalseDone].Rate != nil {
		t.Fatalf("unmeasured class must be UNKNOWN nil rate: %+v", rep.Result.Classes[fourfail.FalseDone])
	}
	if rep.Stock.Counts[fourfail.StockSuccessor] != 1 || rep.Stock.Counts[fourfail.StockKeep] != 1 {
		t.Fatalf("stock counts=%v", rep.Stock.Counts)
	}
	empty := ComputeFourFail(nil, now, 24)
	if empty.Result.Overall != fourfail.Unknown || empty.Stock.Verdict != fourfail.Unknown {
		t.Fatalf("empty must be UNKNOWN: %+v", empty)
	}
}

func TestFourFailWriterOptInDefaultOff(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "session-ff", State: StateRunning, ExternalID: "ext-ff",
		DispatchedAt: now.Add(-time.Hour).UnixMilli(), CreatedAt: now.Add(-time.Hour).UnixMilli(),
		UpdatedAt: now.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	base := ReconcileOptions{
		Now: now, TranscriptRoot: dir, InboxRoot: dir,
		SkipCodegSync: true, SkipDispatchSync: true, SkipTaskSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
	res, err := l.ReconcileLanes(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	if res.FourFail != nil {
		t.Fatalf("default must not write four-fail: %+v", res.FourFail)
	}
	if latest, err := l.LatestFourFail(ctx); err != nil || latest.GeneratedAtMS != 0 {
		t.Fatalf("default wrote row: %+v %v", latest, err)
	}
	base.MaterializeFourFail = true
	res, err = l.ReconcileLanes(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	if res.FourFail == nil {
		t.Fatal("opt-in missing report")
	}
	latest, err := l.LatestFourFail(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if latest.GeneratedAtMS != res.FourFail.GeneratedAtMS ||
		latest.Result.Overall != res.FourFail.Result.Overall ||
		latest.Stock.Verdict != res.FourFail.Stock.Verdict {
		t.Fatalf("readback mismatch: %+v vs %+v", latest, res.FourFail)
	}
}
