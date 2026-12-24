package bridgedb

import (
	"context"
	"path/filepath"
	"testing"
)

func TestCheckResultRecordLatestSummary(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "bridge.db"), NoRegister: true})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	base := CheckResultRecord{
		Source: "dash_db_read", Name: "applied", Subject: "colab",
		Status: CheckStatusUnknown, ObservedAtMS: 1000,
		Detail: "evidence window incomplete", EvidenceRef: "ledger:frames<30",
	}
	inserted, err := st.RecordCheckResult(ctx, base)
	if err != nil || !inserted {
		t.Fatalf("RecordCheckResult = %v, %v; want true, nil", inserted, err)
	}
	// Idempotent: same (source,name,subject,observed_at_ms) never duplicates.
	if inserted, err = st.RecordCheckResult(ctx, base); err != nil || inserted {
		t.Fatalf("duplicate RecordCheckResult = %v, %v; want false, nil", inserted, err)
	}
	pass := base
	pass.Status, pass.ObservedAtMS, pass.Detail = CheckStatusPass, 2000, "applied=true diff=0"
	dur := int64(42)
	pass.DurationMS = &dur
	if inserted, err = st.RecordCheckResult(ctx, pass); err != nil || !inserted {
		t.Fatalf("RecordCheckResult pass = %v, %v; want true, nil", inserted, err)
	}
	other := CheckResultRecord{Source: "colab_cred_db", Name: "import", Status: CheckStatusFail, ObservedAtMS: 1500}
	if _, err = st.RecordCheckResult(ctx, other); err != nil {
		t.Fatalf("RecordCheckResult other: %v", err)
	}

	latest, err := st.LatestCheckResults(ctx, "dash_db_read")
	if err != nil {
		t.Fatalf("LatestCheckResults: %v", err)
	}
	if len(latest) != 1 || latest[0].Status != CheckStatusPass || latest[0].ObservedAtMS != 2000 {
		t.Fatalf("latest = %+v; want single pass@2000", latest)
	}
	if latest[0].DurationMS == nil || *latest[0].DurationMS != 42 {
		t.Fatalf("duration = %v; want 42", latest[0].DurationMS)
	}
	// A never-observed source yields no rows (UNKNOWN), never a synthetic 0/pass.
	none, err := st.LatestCheckResults(ctx, "never_seen")
	if err != nil || len(none) != 0 {
		t.Fatalf("LatestCheckResults(never_seen) = %v, %v; want empty, nil", none, err)
	}

	sum, err := st.CheckResultSummary(ctx, 0)
	if err != nil {
		t.Fatalf("CheckResultSummary: %v", err)
	}
	if sum.Total != 3 || sum.ByStatus[CheckStatusPass] != 1 ||
		sum.ByStatus[CheckStatusFail] != 1 || sum.ByStatus[CheckStatusUnknown] != 1 {
		t.Fatalf("summary = %+v; want total=3 pass/fail/unknown=1", sum)
	}
	if len(sum.Sources) != 2 {
		t.Fatalf("summary sources = %v; want 2 observed sources", sum.Sources)
	}

	// Invalid status and missing identity are rejected, not stored as unknown.
	bad := base
	bad.Status, bad.ObservedAtMS = "green", 3000
	if _, err = st.RecordCheckResult(ctx, bad); err == nil {
		t.Fatalf("invalid status must be rejected")
	}
	bad = base
	bad.Source, bad.ObservedAtMS = "", 3000
	if _, err = st.RecordCheckResult(ctx, bad); err == nil {
		t.Fatalf("empty source must be rejected")
	}
	// The table CHECK rejects out-of-enum status even bypassing Go validation.
	if _, err = st.SQL().ExecContext(ctx,
		`INSERT INTO check_results(source,name,subject,status,observed_at_ms) VALUES('x','y','','green',1)`); err == nil {
		t.Fatalf("table must reject out-of-enum status")
	}
}
