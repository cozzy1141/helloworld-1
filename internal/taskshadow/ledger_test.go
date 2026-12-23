package taskshadow

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func openAuthorityDB(t *testing.T) (*bridgedb.Store, context.Context) {
	t.Helper()
	ctx := context.Background()
	st, err := bridgedb.Open(ctx, bridgedb.Options{
		Path: filepath.Join(t.TempDir(), "bridge.db"),
		Role: "taskshadow-test",
	})
	if err != nil {
		t.Fatalf("open authority: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	for _, id := range []string{"t1", "t2"} {
		if _, err := st.CreateTask(ctx, bridgedb.TaskCreate{TaskID: id, Title: id + " title"}); err != nil {
			t.Fatalf("create %s: %v", id, err)
		}
	}
	claim, err := st.ClaimTask(ctx, "t1", "owner-1", time.Minute)
	if err != nil {
		t.Fatalf("claim t1: %v", err)
	}
	if _, err := st.StartTask(ctx, "t1", "owner-1", claim.Token, claim.Epoch); err != nil {
		t.Fatalf("start t1: %v", err)
	}
	return st, ctx
}

func TestLedgerWriterReaderReconcileAndExit(t *testing.T) {
	st, ctx := openAuthorityDB(t)
	auth, err := ReadAuthority(ctx, st.SQL())
	if err != nil {
		t.Fatalf("read authority: %v", err)
	}
	if auth.AttemptsSource != "epoch_projection" {
		t.Fatalf("attempts source = %q, want epoch_projection", auth.AttemptsSource)
	}
	if len(auth.Records) != 2 || auth.Digest == "" {
		t.Fatalf("authority = %+v", auth)
	}

	l, err := OpenLedger(filepath.Join(t.TempDir(), "shadow.db"))
	if err != nil {
		t.Fatalf("open ledger: %v", err)
	}
	t.Cleanup(func() { _ = l.Close() })
	now := time.Now().UTC()
	if _, err := l.InitPlan(ctx, "lane-r4", now.Add(time.Hour), now.Add(2*time.Hour), now); err != nil {
		t.Fatalf("init plan: %v", err)
	}

	// Writer -> reader: real authority rows become real observation rows.
	w, err := l.WriteObservations(ctx, auth.Records, WriteOptions{Writer: "shadow-writer", Source: "authority_projection", At: now})
	if err != nil || w.Written != 2 {
		t.Fatalf("write = %+v err=%v", w, err)
	}
	obs, err := l.LatestObservations(ctx)
	if err != nil {
		t.Fatalf("read observations: %v", err)
	}
	rep := Diff(auth.Records, obs)
	if !rep.OK || rep.Match != 2 {
		t.Fatalf("clean diff = %+v", rep)
	}

	// The observation journal is append-only.
	if _, err := l.db.ExecContext(ctx, `UPDATE task_observations SET state='tampered'`); err == nil {
		t.Fatal("UPDATE observation must be blocked")
	}
	if _, err := l.db.ExecContext(ctx, `DELETE FROM task_observations`); err == nil {
		t.Fatal("DELETE observation must be blocked")
	}

	// A divergent observation blocks; reconcile repairs it.
	bad := int64(9)
	if _, err := l.WriteObservations(ctx, []Record{{TaskID: "t1", State: "settled", Attempts: &bad, Epoch: &bad}},
		WriteOptions{Writer: "executor", Source: "executor_claim", At: now}); err != nil {
		t.Fatal(err)
	}
	obs, _ = l.LatestObservations(ctx)
	rep = Diff(auth.Records, obs)
	if rep.StateMismatch != 1 || rep.OK {
		t.Fatalf("divergent diff = %+v", rep)
	}
	dec := EvaluateExit(rep, ExitOptions{Now: now, CutoverAt: now.Add(time.Hour), DeleteAt: now.Add(2 * time.Hour), Owner: "lane-r4"})
	if dec.CanExit || !contains(dec.Reason, "DIFF:1") {
		t.Fatalf("blocked exit = %+v", dec)
	}
	if id, err := l.RecordReceipt(ctx, rep, dec, auth.Digest); err != nil || id == 0 {
		t.Fatalf("record blocked receipt id=%d err=%v", id, err)
	}
	if _, err := l.PurgeDue(ctx, now.Add(3*time.Hour)); err == nil {
		t.Fatal("purge must refuse a blocked exit")
	}
	rec, err := l.Reconcile(ctx, auth.Records, ReconcileOptions{WriteOptions: WriteOptions{Writer: "shadow-reconciler", At: now}})
	if err != nil {
		t.Fatalf("reconcile err=%v", err)
	}
	if rec.Repaired != 1 || rec.Written != 1 {
		t.Fatalf("reconcile result = %+v", rec)
	}
	obs, _ = l.LatestObservations(ctx)
	rep = Diff(auth.Records, obs)
	if !rep.OK {
		t.Fatalf("diff after reconcile = %+v", rep)
	}

	// Orphan observation is explicit ONLY_IN_DB (never dropped), then
	// retracted explicitly (never deleted).
	zero := int64(0)
	if _, err := l.WriteObservations(ctx, []Record{{TaskID: "ghost", State: "queued", Attempts: &zero, Epoch: &zero}},
		WriteOptions{Writer: "executor", Source: "executor_claim", At: now}); err != nil {
		t.Fatal(err)
	}
	obs, _ = l.LatestObservations(ctx)
	rep = Diff(auth.Records, obs)
	if rep.OnlyInDB != 1 || rep.OK {
		t.Fatalf("orphan diff = %+v", rep)
	}
	raw, latest, retracted, err := l.ObservationCounts(ctx)
	if err != nil || raw != 5 || latest != 3 || retracted != 0 {
		t.Fatalf("counts raw=%d latest=%d retracted=%d err=%v", raw, latest, retracted, err)
	}
	rec, err = l.Reconcile(ctx, auth.Records, ReconcileOptions{
		WriteOptions: WriteOptions{Writer: "shadow-reconciler", At: now}, RetractOrphans: true,
	})
	if err != nil || len(rec.Retracted) != 1 || rec.Retracted[0] != "ghost" {
		t.Fatalf("retract = %+v err=%v", rec, err)
	}
	raw, latest, retracted, _ = l.ObservationCounts(ctx)
	if raw != 5 || latest != 2 || retracted != 1 {
		t.Fatalf("after retract raw=%d latest=%d retracted=%d", raw, latest, retracted)
	}
	obs, _ = l.LatestObservations(ctx)
	if rep = Diff(auth.Records, obs); !rep.OK {
		t.Fatalf("diff after retract = %+v", rep)
	}

	// A stale observation blocks until reconcile refreshes it.
	old := int64(0)
	if _, err := l.WriteObservations(ctx, []Record{{TaskID: "t2", State: auth.States["t2"], Attempts: &zero, Epoch: &zero, ObservedAt: &old}},
		WriteOptions{Writer: "executor", Source: "executor_claim", At: now}); err != nil {
		t.Fatal(err)
	}
	obs, _ = l.LatestObservations(ctx)
	rep = Diff(auth.Records, obs)
	if rep.Stale != 1 {
		t.Fatalf("stale diff = %+v", rep)
	}
	if rec, err = l.Reconcile(ctx, auth.Records, ReconcileOptions{WriteOptions: WriteOptions{Writer: "shadow-reconciler", At: now}}); err != nil || rec.Stale != 1 {
		t.Fatalf("stale reconcile = %+v err=%v", rec, err)
	}
	obs, _ = l.LatestObservations(ctx)
	if rep = Diff(auth.Records, obs); !rep.OK {
		t.Fatalf("diff after stale reconcile = %+v", rep)
	}

	// Authority is untouched: same digest after every shadow operation.
	after, err := ReadAuthority(ctx, st.SQL())
	if err != nil {
		t.Fatalf("reread authority: %v", err)
	}
	if after.Digest != auth.Digest {
		t.Fatalf("authority digest changed: %s -> %s (dual write)", auth.Digest, after.Digest)
	}

	// Clean exit receipt, then purge only after the delete date.
	dec = EvaluateExit(rep, ExitOptions{Now: now, CutoverAt: now.Add(time.Hour), DeleteAt: now.Add(2 * time.Hour), Owner: "lane-r4"})
	if !dec.CanExit {
		t.Fatalf("clean exit = %+v", dec)
	}
	if id, err := l.RecordReceipt(ctx, rep, dec, after.Digest); err != nil || id == 0 {
		t.Fatalf("record clean receipt id=%d err=%v", id, err)
	}
	if due, err := l.PurgeDue(ctx, now.Add(time.Hour)); err != nil || due {
		t.Fatalf("purge before delete: due=%v err=%v", due, err)
	}
	if due, err := l.PurgeDue(ctx, now.Add(3*time.Hour)); err != nil || !due {
		t.Fatalf("purge after delete: due=%v err=%v", due, err)
	}
	if _, err := os.Stat(l.Path()); !os.IsNotExist(err) {
		t.Fatalf("shadow file still exists after purge: %v", err)
	}
}

func TestOpenLedgerRefusesNonTempPath(t *testing.T) {
	if _, err := OpenLedger(filepath.Join(string(filepath.Separator), "var", "tmp", "shadow.db")); err == nil {
		t.Fatal("shadow outside the temp dir must be refused")
	}
	if _, err := OpenLedger(""); err == nil {
		t.Fatal("empty shadow path must be refused")
	}
}

func TestInitPlanRefusesWindowChange(t *testing.T) {
	ctx := context.Background()
	l, err := OpenLedger(filepath.Join(t.TempDir(), "shadow.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	now := time.Now().UTC()
	if _, err := l.InitPlan(ctx, "o", now.Add(time.Hour), now.Add(2*time.Hour), now); err != nil {
		t.Fatal(err)
	}
	if _, err := l.InitPlan(ctx, "o", now.Add(2*time.Hour), now.Add(3*time.Hour), now); err == nil {
		t.Fatal("changing the declared window must be refused")
	}
	if _, err := l.InitPlan(ctx, "o", now.Add(25*time.Hour), now.Add(26*time.Hour), now); err == nil {
		t.Fatal("a window beyond 24h must be refused")
	}
}
