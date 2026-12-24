package bridgedb

import (
	"context"
	"testing"
	"time"
)

// S1 防丢弃 P1-3: running 同态观察续租 claim;已过期 claim 不被观察复活
// (留给 reap);同态 SLA deadline 不许推后,状态推进才换新 deadline。

func TestRecordTaskObservationRunningRenewsLiveClaimOnly(t *testing.T) {
	ctx := context.Background()
	now := time.UnixMilli(1700000000000).UTC()
	st := openTaskTestStoreAt(t, &now)
	obs := TaskObservation{
		Task: Task{TaskID: "renew-1", LaneID: "renew-1", Source: TaskSourceOwner,
			Title: "renew", State: TaskStateRunning, CreatedAt: now.UnixMilli(),
			UpdatedAt: now.UnixMilli(), StartedAt: now.UnixMilli()},
		NowMS: now.UnixMilli(),
	}
	if _, err := st.RecordTaskObservation(ctx, obs); err != nil {
		t.Fatal(err)
	}
	first, err := st.GetTask(ctx, "renew-1")
	if err != nil {
		t.Fatal(err)
	}
	// 30 分钟后同态观察(描述不变):claim 必须续租。
	obs.NowMS = now.Add(30 * time.Minute).UnixMilli()
	if _, err := st.RecordTaskObservation(ctx, obs); err != nil {
		t.Fatal(err)
	}
	second, err := st.GetTask(ctx, "renew-1")
	if err != nil {
		t.Fatal(err)
	}
	if second.ClaimExpiresAt <= first.ClaimExpiresAt {
		t.Fatalf("live claim not renewed: %d -> %d", first.ClaimExpiresAt, second.ClaimExpiresAt)
	}
	if second.Epoch != first.Epoch {
		t.Fatalf("renew changed epoch %d -> %d", first.Epoch, second.Epoch)
	}
	// claim 已过期时同态观察不许复活它:过期回收归 reap。
	obs.NowMS = second.ClaimExpiresAt + int64(time.Minute/time.Millisecond)
	if _, err := st.RecordTaskObservation(ctx, obs); err != nil {
		t.Fatal(err)
	}
	third, err := st.GetTask(ctx, "renew-1")
	if err != nil {
		t.Fatal(err)
	}
	if third.ClaimExpiresAt != second.ClaimExpiresAt {
		t.Fatalf("expired claim was resurrected by observation: %d -> %d", second.ClaimExpiresAt, third.ClaimExpiresAt)
	}
}

func TestRecordTaskObservationSLANotPostponedSameState(t *testing.T) {
	ctx := context.Background()
	now := time.UnixMilli(1700000000000).UTC()
	st := openTaskTestStoreAt(t, &now)
	base := now.UnixMilli()
	hour := int64(time.Hour / time.Millisecond)
	obs := TaskObservation{
		Task: Task{TaskID: "sla-guard-1", LaneID: "sla-guard-1", Source: TaskSourceOwner,
			Title: "sla", State: TaskStateSettled, CreatedAt: base - hour,
			UpdatedAt: base, SLADeadlineAt: base + 2*hour},
		NowMS: base,
	}
	if _, err := st.RecordTaskObservation(ctx, obs); err != nil {
		t.Fatal(err)
	}
	// 同态重投影带更晚 deadline:不许推后。
	obs.Task.SLADeadlineAt = base + 5*hour
	obs.NowMS = base + hour
	if _, err := st.RecordTaskObservation(ctx, obs); err != nil {
		t.Fatal(err)
	}
	task, err := st.GetTask(ctx, "sla-guard-1")
	if err != nil {
		t.Fatal(err)
	}
	if task.SLADeadlineAt != base+2*hour {
		t.Fatalf("same-state sla postponed: %d want %d", task.SLADeadlineAt, base+2*hour)
	}
	// 状态推进 settled->merged:新锚 deadline 生效。
	obs.Task.State = TaskStateMerged
	obs.Task.UpdatedAt = base + hour
	obs.Task.SLADeadlineAt = base + 3*hour
	if _, err := st.RecordTaskObservation(ctx, obs); err != nil {
		t.Fatal(err)
	}
	task, err = st.GetTask(ctx, "sla-guard-1")
	if err != nil {
		t.Fatal(err)
	}
	if task.SLADeadlineAt != base+3*hour {
		t.Fatalf("advanced-state sla=%d want %d", task.SLADeadlineAt, base+3*hour)
	}
}
