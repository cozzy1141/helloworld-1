package bridgedb

// evidence-events-table (change_kind=infra; integration/acceptance/regression).
// S1 happy, S2 boundary/dedupe, S3 error/rollback, S4 wiring (deploy canary
// same tx + startup self-report), S5 regression (migration row + retention),
// S7 lifecycle (history survives reopen), S8 presentation is dash-side.

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func openEvidenceStore(t *testing.T) (*Store, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := Open(context.Background(), Options{Path: path, NoRegister: true, Version: "test-rev"})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st, path
}

func countKeyword(t *testing.T, st *Store, table, keyword string) int {
	t.Helper()
	var n int
	q := "SELECT COUNT(*) FROM " + table + " WHERE keyword LIKE '%' || ? || '%'"
	if err := st.SQL().QueryRowContext(context.Background(), q, keyword).Scan(&n); err != nil {
		t.Fatalf("count %s %s: %v", table, keyword, err)
	}
	return n
}

func TestEvidenceEventsMigrationAndAppend(t *testing.T) {
	ctx := context.Background()
	st, path := openEvidenceStore(t)

	// S1/S5: migration created both tables and the migrated marker row is
	// probe-visible (keeper immutable read ignores WAL, so append must
	// checkpoint; the migration row is checked the same way below).
	if n := countKeyword(t, st, "evidence_events", EvidenceKeywordMigrated); n != 1 {
		t.Fatalf("evidence_events_migrated rows=%d want 1", n)
	}
	var flagTables int
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='flag_audit'`).Scan(&flagTables); err != nil || flagTables != 1 {
		t.Fatalf("flag_audit table count=%d err=%v", flagTables, err)
	}

	ev := EvidenceEvent{
		RowID: "evidence-events-table", Keyword: EvidenceKeywordWritten + ":dash_login_ok",
		Value: "ok remote=127.0.0.1", Component: "dash", Revision: "rev-1",
		TS: time.Now().UnixMilli(),
		Flag: &FlagAudit{FlagName: "BRIDGE_DASH_PASSWORD", OldValue: "", NewValue: "on"},
	}
	inserted, err := st.AppendEvidenceEvent(ctx, ev)
	if err != nil || !inserted {
		t.Fatalf("AppendEvidenceEvent=%v,%v want true,nil", inserted, err)
	}
	if n := countKeyword(t, st, "evidence_events", EvidenceKeywordWritten); n < 1 {
		t.Fatalf("evidence_event_written rows=%d want >=1", n)
	}
	if n := countKeyword(t, st, "flag_audit", FlagAuditKeywordWritten); n != 1 {
		t.Fatalf("flag_audit_written rows=%d want 1", n)
	}

	// S2: same row_id+keyword+revision dedupes, value is not overwritten.
	dup := ev
	dup.Value = "changed"
	inserted, err = st.AppendEvidenceEvent(ctx, dup)
	if err != nil || inserted {
		t.Fatalf("duplicate append=%v,%v want false,nil", inserted, err)
	}
	items, err := st.ListEvidenceEvents(ctx, 10)
	if err != nil || len(items) == 0 {
		t.Fatalf("ListEvidenceEvents=%v,%v", items, err)
	}
	for _, it := range items {
		if it.RowID == ev.RowID && it.Value == "changed" {
			t.Fatalf("dedupe overwrote value: %+v", it)
		}
	}

	// Keeper probe口径: immutable=1 read (ignores WAL) must already see the
	// row, i.e. AppendEvidenceEvent checkpointed the WAL.
	ro, err := OpenPassiveReadOnly(ctx, path)
	if err != nil {
		t.Fatalf("OpenPassiveReadOnly: %v", err)
	}
	defer ro.Close()
	if n := countKeyword(t, ro, "evidence_events", EvidenceKeywordWritten); n < 1 {
		t.Fatalf("immutable read evidence_event_written=%d want >=1 (WAL not checkpointed)", n)
	}
}

func TestEvidenceEventsBoundaryAndRollback(t *testing.T) {
	ctx := context.Background()
	st, _ := openEvidenceStore(t)
	base := EvidenceEvent{RowID: "r1", Keyword: EvidenceKeywordWritten + ":x",
		Value: "v", Component: "dash", Revision: "rev-1", TS: time.Now().UnixMilli()}
	for name, mut := range map[string]func(*EvidenceEvent){
		"empty row_id":    func(e *EvidenceEvent) { e.RowID = " " },
		"empty keyword":   func(e *EvidenceEvent) { e.Keyword = "" },
		"empty value":     func(e *EvidenceEvent) { e.Value = "" },
		"empty component": func(e *EvidenceEvent) { e.Component = "" },
		"empty revision":  func(e *EvidenceEvent) { e.Revision = "" },
		"oversize value":  func(e *EvidenceEvent) { e.Value = strings.Repeat("x", 4096) },
	} {
		ev := base
		mut(&ev)
		if _, err := st.AppendEvidenceEvent(ctx, ev); err == nil {
			t.Fatalf("%s must be rejected", name)
		}
	}
	// S3: invalid flag audit rolls the whole write back: no evidence row,
	// no flag row, no fake PASS surface.
	ev := base
	ev.RowID = "rollback-row"
	ev.Flag = &FlagAudit{FlagName: "", NewValue: "on"}
	if _, err := st.AppendEvidenceEvent(ctx, ev); err == nil {
		t.Fatal("empty flag name must be rejected")
	}
	var n int
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM evidence_events WHERE row_id='rollback-row'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("rollback left %d evidence rows err=%v", n, err)
	}
	if _, err := st.ListEvidenceEvents(ctx, 201); err == nil {
		t.Fatal("limit >200 must be rejected")
	}
}

func TestEvidenceEventsRetentionBounded(t *testing.T) {
	ctx := context.Background()
	st, _ := openEvidenceStore(t)
	now := time.Now().UnixMilli()
	old := EvidenceEvent{RowID: "old-row", Keyword: EvidenceKeywordWritten + ":old",
		Value: "v", Component: "dash", Revision: "rev-0", TS: now - 91*24*3600*1000}
	if _, err := st.AppendEvidenceEvent(ctx, old); err != nil {
		t.Fatalf("append old: %v", err)
	}
	fresh := old
	fresh.RowID, fresh.Revision, fresh.TS = "fresh-row", "rev-1", now
	if _, err := st.AppendEvidenceEvent(ctx, fresh); err != nil {
		t.Fatalf("append fresh: %v", err)
	}
	var n int
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM evidence_events WHERE row_id='old-row'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("retention kept old row n=%d err=%v", n, err)
	}
	// Migration marker survives retention (lifecycle history anchor).
	if n := countKeyword(t, st, "evidence_events", EvidenceKeywordMigrated); n != 1 {
		t.Fatalf("migration marker after retention=%d want 1", n)
	}
}

func TestEvidenceEventsDeployCanarySameTxAndStartup(t *testing.T) {
	ctx := context.Background()
	st, _ := openEvidenceStore(t)

	// S4 wiring: deploy canary record writes its evidence row in the same tx.
	if _, err := st.RecordDeployCanaryResult(ctx, canaryFixture("run-evidence")); err != nil {
		t.Fatalf("RecordDeployCanaryResult: %v", err)
	}
	var n int
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM evidence_events WHERE row_id='deploy:run-evidence' AND keyword LIKE '%deploy_canary%'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("deploy evidence rows=%d err=%v want 1", n, err)
	}
	// Idempotent canary replay does not duplicate the evidence row.
	if _, err := st.RecordDeployCanaryResult(ctx, canaryFixture("run-evidence")); err != nil {
		t.Fatalf("canary replay: %v", err)
	}
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM evidence_events WHERE row_id='deploy:run-evidence'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("deploy evidence after replay=%d err=%v want 1", n, err)
	}

	// S4 enable/wiring startup self-report, dedupe by revision.
	flags := map[string]string{"BRIDGE_DB_ENABLE": "all", "BRIDGE_DB_WRITE": "unset"}
	if err := st.RecordStartupEvidence(ctx, "stateowner", "rev-9", flags); err != nil {
		t.Fatalf("RecordStartupEvidence: %v", err)
	}
	if err := st.RecordStartupEvidence(ctx, "stateowner", "rev-9", flags); err != nil {
		t.Fatalf("RecordStartupEvidence replay: %v", err)
	}
	if n := countKeyword(t, st, "flag_audit", FlagAuditKeywordWritten); n != 2 {
		t.Fatalf("startup flag_audit rows=%d want 2 (deduped)", n)
	}
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM evidence_events WHERE keyword LIKE '%wiring%' AND revision='rev-9'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("wiring rows=%d err=%v want 1", n, err)
	}
}

func TestEvidenceEventsLifecycleReopen(t *testing.T) {
	// S7: removing/restarting the writer component does not lose history;
	// re-registering (reopen + startup self-report) continues the chain.
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := Open(ctx, Options{Path: path, NoRegister: true, Version: "rev-1"})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := st.RecordStartupEvidence(ctx, "stateowner", "rev-1",
		map[string]string{"BRIDGE_DB_ENABLE": "all"}); err != nil {
		t.Fatalf("startup: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	st2, err := Open(ctx, Options{Path: path, NoRegister: true, Version: "rev-2"})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer st2.Close()
	items, err := st2.ListEvidenceEvents(ctx, 0)
	if err != nil || len(items) == 0 {
		t.Fatalf("history after reopen=%v,%v", items, err)
	}
	if err := st2.RecordStartupEvidence(ctx, "", "rev-2", nil); err == nil {
		t.Fatal("empty component must be rejected")
	}
	if err := st2.RecordStartupEvidence(ctx, "stateowner", "rev-2",
		map[string]string{"BRIDGE_DB_ENABLE": "all"}); err != nil {
		t.Fatalf("startup rev-2: %v", err)
	}
	if n := countKeyword(t, st2, "flag_audit", FlagAuditKeywordWritten); n != 2 {
		t.Fatalf("flag_audit across revisions=%d want 2", n)
	}
}
