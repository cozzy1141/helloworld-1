package lanequeue

import (
	"context"
	"fmt"
	"testing"
)

// The dynconc applier writes through ApplyDynconcTarget and Engine.Tick
// really dispatches up to the new limit above the legacy 18, then really
// stops claiming when the applied target drops below the watermark.
func TestApplyDynconcTargetDrivesEngine(t *testing.T) {
	s, _ := testStore(t, 40)
	ctx := context.Background()
	for i := 0; i < 30; i++ {
		enqueueTest(t, s, fmt.Sprintf("d-applied-%02d", i), 0)
	}
	capacity := &fakeCapacity{slots: []Slot{{Backend: "colab", Free: 100}}}
	disp := &fakeDispatcher{res: Result{ExternalID: "ext"}}
	eng := &Engine{Store: s, Dispatcher: disp, Capacity: capacity, MaxBatch: 64}

	// Applied heavy target 20 (clamped 21 - canary 1): honoured verbatim.
	pol, err := s.ApplyDynconcTarget(ctx, 20, 0, 8)
	if err != nil {
		t.Fatal(err)
	}
	if pol.Effective() != 20 || pol.HardMax != 0 || pol.Target != DefaultTargetSlots {
		t.Fatalf("applied policy=%+v, want effective=20 hard=0 target preserved", pol)
	}
	res, err := eng.Tick(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if res.SlotLimit != 20 || len(res.Dispatched) != 20 || disp.calls != 20 {
		t.Fatalf("applied tick limit=%d dispatched=%d calls=%d, want 20/20/20",
			res.SlotLimit, len(res.Dispatched), disp.calls)
	}

	// AIMD fast-down applied target 5 (< watermark 8): no floor, no new
	// claims, nothing killed (active stays 20).
	if _, err := s.ApplyDynconcTarget(ctx, 5, 0, 8); err != nil {
		t.Fatal(err)
	}
	res, err = eng.Tick(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if res.SlotLimit != 5 || len(res.Dispatched) != 0 || res.ActiveSlots != 20 || disp.calls != 20 {
		t.Fatalf("down tick limit=%d dispatched=%d active=%d calls=%d, want 5/0/20/20",
			res.SlotLimit, len(res.Dispatched), res.ActiveSlots, disp.calls)
	}
	if !res.SlotWatermarkLow {
		t.Fatalf("watermark warning missing: %+v", res)
	}
}
