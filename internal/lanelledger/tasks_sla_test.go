package lanelledger

import (
	"context"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// S1 防丢弃 P1-3: materialize 必须派生 SLA deadline、owner tick 必须回收
// 过期 claim、running 同态观察必须续租。以下测试先于实现写就（fail-first）。

func TestMaterializeTasksDerivesSLADeadlines(t *testing.T) {
	l, _ := testLedger(t)
	ctx := context.Background()
	base := time.Now().Add(-30 * time.Minute).UnixMilli()
	lanes := []Lane{
		{LaneID: "sla-settled", State: StateSettled, Marker: "m1",
			CreatedAt: base - int64(time.Hour/time.Millisecond), SettledAt: base, UpdatedAt: base},
		{LaneID: "sla-merged", State: StateMerged, Marker: "m2",
			CreatedAt: base - int64(2*time.Hour/time.Millisecond), UpdatedAt: base},
		{LaneID: "sla-q-p0", State: StateQueued, Marker: "m3",
			CreatedAt: base, QueuedAt: base, UpdatedAt: base,
			Metadata: map[string]any{"priority": "P0"}},
		{LaneID: "sla-q-p1", State: StateQueued, Marker: "m4",
			CreatedAt: base, QueuedAt: base, UpdatedAt: base,
			Metadata: map[string]any{"priority": "P1"}},
		{LaneID: "sla-q-p2", State: StateQueued, Marker: "m5",
			CreatedAt: base, QueuedAt: base, UpdatedAt: base,
			Metadata: map[string]any{"priority": "P2"}},
		{LaneID: "sla-q-default", State: StateQueued, Marker: "m6",
			CreatedAt: base, QueuedAt: base, UpdatedAt: base},
	}
	opts := ReconcileOptions{Now: time.UnixMilli(base + int64(time.Minute/time.Millisecond))}
	if _, errs := l.materializeTasks(ctx, opts, lanes); len(errs) > 0 {
		t.Fatalf("materialize errs: %v", errs)
	}
	hour := int64(time.Hour / time.Millisecond)
	want := map[string]int64{
		"sla-settled":   base + 2*hour,
		"sla-merged":    base + 2*hour,
		"sla-q-p0":      base + 4*hour,
		"sla-q-p1":      base + 24*hour,
		"sla-q-p2":      base + 7*24*hour,
		"sla-q-default": base + 24*hour,
	}
	for id, deadline := range want {
		task, err := l.store.GetTask(ctx, id)
		if err != nil {
			t.Fatalf("get %s: %v", id, err)
		}
		if task.SLADeadlineAt != deadline {
			t.Errorf("%s sla_deadline_at=%d want %d (state=%s)", id, task.SLADeadlineAt, deadline, task.State)
		}
	}
	// ReconcileTasks 的 SLA 报告不再恒空的反面:deadline 未到时不误报。
	rec, err := l.store.ReconcileTasks(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(rec.SLAOverdue) != 0 {
		t.Errorf("sla_overdue=%v want empty before deadlines", rec.SLAOverdue)
	}
}

func TestMaterializeTasksSLANotPostponedByRetick(t *testing.T) {
	l, _ := testLedger(t)
	ctx := context.Background()
	base := time.Now().Add(-30 * time.Minute).UnixMilli()
	hour := int64(time.Hour / time.Millisecond)
	// merged 无 SettledAt:锚只能取 UpdatedAt;第二 tick UpdatedAt 前移,
	// deadline 不许跟着推后。
	lane := Lane{LaneID: "sla-merged-anchor", State: StateMerged, Marker: "m",
		CreatedAt: base - 2*hour, UpdatedAt: base}
	if _, errs := l.materializeTasks(ctx, ReconcileOptions{Now: time.UnixMilli(base)}, []Lane{lane}); len(errs) > 0 {
		t.Fatalf("tick1 errs: %v", errs)
	}
	lane.UpdatedAt = base + 50*int64(time.Minute/time.Millisecond)
	if _, errs := l.materializeTasks(ctx, ReconcileOptions{Now: time.UnixMilli(base + hour)}, []Lane{lane}); len(errs) > 0 {
		t.Fatalf("tick2 errs: %v", errs)
	}
	task, err := l.store.GetTask(ctx, lane.LaneID)
	if err != nil {
		t.Fatal(err)
	}
	if task.SLADeadlineAt != base+2*hour {
		t.Fatalf("sla_deadline_at=%d want %d (retick must not postpone)", task.SLADeadlineAt, base+2*hour)
	}
}

func TestMaterializeTasksReapsExpiredClaimWithoutLane(t *testing.T) {
	l, _ := testLedger(t)
	ctx := context.Background()
	if _, err := l.store.CreateTask(ctx, bridgedb.TaskCreate{TaskID: "orphan-expired", Title: "t"}); err != nil {
		t.Fatal(err)
	}
	claim, err := l.store.ClaimTask(ctx, "orphan-expired", "worker-a", time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := l.store.StartTask(ctx, "orphan-expired", "worker-a", claim.Token, claim.Epoch); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-time.Hour).UnixMilli()
	if _, err := l.store.SQL().ExecContext(ctx,
		`UPDATE tasks SET claim_expires_at=? WHERE task_id=?`, past, "orphan-expired"); err != nil {
		t.Fatal(err)
	}
	// owner tick:没有对应 lane 的过期 claim 也必须被回收回 queued,
	// 且 reap 计数进结果不静默吞。
	reaped, errs := l.materializeTasks(ctx, ReconcileOptions{Now: time.Now()}, nil)
	if len(errs) > 0 {
		t.Fatalf("materialize errs: %v", errs)
	}
	if reaped != 1 {
		t.Fatalf("reaped=%d want 1", reaped)
	}
	task, err := l.store.GetTask(ctx, "orphan-expired")
	if err != nil {
		t.Fatal(err)
	}
	if task.State != bridgedb.TaskStateQueued || task.ClaimOwner != "" || task.Epoch != claim.Epoch+1 {
		t.Fatalf("expired claim not reaped by owner tick: %+v", task)
	}
}

func TestMaterializeTasksRunningObservationRenewsClaim(t *testing.T) {
	l, _ := testLedger(t)
	ctx := context.Background()
	base := time.Now().UnixMilli()
	lane := Lane{LaneID: "renew-running", State: StateRunning, Marker: "m",
		CreatedAt: base, UpdatedAt: base}
	if _, errs := l.materializeTasks(ctx, ReconcileOptions{Now: time.UnixMilli(base)}, []Lane{lane}); len(errs) > 0 {
		t.Fatalf("tick1 errs: %v", errs)
	}
	first, err := l.store.GetTask(ctx, lane.LaneID)
	if err != nil {
		t.Fatal(err)
	}
	if first.ClaimExpiresAt <= base {
		t.Fatalf("tick1 claim_expires_at=%d want > %d", first.ClaimExpiresAt, base)
	}
	later := base + 30*int64(time.Minute/time.Millisecond)
	if _, errs := l.materializeTasks(ctx, ReconcileOptions{Now: time.UnixMilli(later)}, []Lane{lane}); len(errs) > 0 {
		t.Fatalf("tick2 errs: %v", errs)
	}
	second, err := l.store.GetTask(ctx, lane.LaneID)
	if err != nil {
		t.Fatal(err)
	}
	if second.ClaimExpiresAt <= first.ClaimExpiresAt {
		t.Fatalf("running same-state observation did not renew: %d -> %d", first.ClaimExpiresAt, second.ClaimExpiresAt)
	}
	if second.Epoch != first.Epoch || second.State != bridgedb.TaskStateRunning {
		t.Fatalf("renew must not change epoch/state: %+v -> %+v", first, second)
	}
}
