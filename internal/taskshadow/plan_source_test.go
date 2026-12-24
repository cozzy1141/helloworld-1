package taskshadow

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

// S1 真对账:receipt 必须记录 plan 来源与 digest,自证对账不得冒充真对账。

func TestDigestRecordsDeterministicAndSensitive(t *testing.T) {
	a := int64(1)
	recs := []Record{
		{TaskID: "t2", State: "queued", Attempts: &a, Epoch: &a},
		{TaskID: "t1", State: "running", Attempts: &a, Epoch: &a},
	}
	d1 := DigestRecords(recs)
	if d1 == "" || d1 != DigestRecords([]Record{recs[1], recs[0]}) {
		t.Fatalf("digest not order-independent: %q", d1)
	}
	changed := []Record{
		{TaskID: "t1", State: "settled", Attempts: &a, Epoch: &a},
		{TaskID: "t2", State: "queued", Attempts: &a, Epoch: &a},
	}
	if DigestRecords(changed) == d1 {
		t.Fatal("digest insensitive to state change")
	}
}

func TestReceiptRecordsPlanSourceAndDigest(t *testing.T) {
	ctx := context.Background()
	l, err := OpenLedger(filepath.Join(t.TempDir(), "shadow.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	now := time.Now().UTC()
	rep := Report{OK: true, PlanRecords: 1, DBRecords: 1, Match: 1, Rows: []Row{}}
	dec := EvaluateExit(rep, ExitOptions{
		Now: now, CutoverAt: now.Add(time.Hour), DeleteAt: now.Add(2 * time.Hour), Owner: "o1",
	})
	if !dec.CanExit {
		t.Fatalf("precondition: clean diff should exit: %+v", dec)
	}
	id, err := l.RecordReceiptWithPlan(ctx, rep, dec, "authdigest",
		PlanSource{Source: "plan_file", Path: "/tmp/PLAN.md", Digest: "plandigest"})
	if err != nil {
		t.Fatal(err)
	}
	if id <= 0 {
		t.Fatalf("receipt id=%d", id)
	}
	rec, ok, err := l.LatestReceipt(ctx)
	if err != nil || !ok {
		t.Fatalf("latest receipt ok=%t err=%v", ok, err)
	}
	if rec.PlanSource != "plan_file" || rec.PlanPath != "/tmp/PLAN.md" || rec.PlanDigest != "plandigest" {
		t.Fatalf("receipt plan provenance lost: %+v", rec)
	}
	// 自证来源同样落 receipt,且 can_exit 必须被 blocker 堵住。
	blocked := EvaluateExit(rep, ExitOptions{
		Now: now, CutoverAt: now.Add(time.Hour), DeleteAt: now.Add(2 * time.Hour), Owner: "o1",
		ExtraBlock: []string{PlanSourceAuthoritySelfBlocker},
	})
	if blocked.CanExit {
		t.Fatal("authority_self must never can_exit")
	}
	if _, err := l.RecordReceiptWithPlan(ctx, rep, blocked, "authdigest",
		PlanSource{Source: PlanSourceAuthoritySelf}); err != nil {
		t.Fatal(err)
	}
	rec, ok, err = l.LatestReceipt(ctx)
	if err != nil || !ok {
		t.Fatalf("latest receipt ok=%t err=%v", ok, err)
	}
	if rec.PlanSource != PlanSourceAuthoritySelf || rec.CanExit {
		t.Fatalf("self receipt = %+v", rec)
	}
}
