package bridgedb

// Mutation-strengthening assertions for evidence_events (slow-lane gremlins
// 68.93% -> boundary/conditional coverage). Same scenarios, exact edges.

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestEvidenceNormalizeBoundaries(t *testing.T) {
	ctx := context.Background()
	st, _ := openEvidenceStore(t)
	now := time.Now().UnixMilli()
	ok := EvidenceEvent{
		RowID: strings.Repeat("r", 256), Keyword: strings.Repeat("k", 256),
		Value: strings.Repeat("v", 1024), Component: strings.Repeat("c", 128),
		Revision: strings.Repeat("x", 256), TS: now,
		Flag: &FlagAudit{FlagName: strings.Repeat("f", 256),
			OldValue: strings.Repeat("o", 512), NewValue: strings.Repeat("n", 512)},
	}
	if inserted, err := st.AppendEvidenceEvent(ctx, ok); err != nil || !inserted {
		t.Fatalf("at-max append=%v,%v", inserted, err)
	}
	for name, mut := range map[string]func(*EvidenceEvent){
		"row_id 257":    func(e *EvidenceEvent) { e.RowID = strings.Repeat("r", 257) },
		"keyword 257":   func(e *EvidenceEvent) { e.Keyword = strings.Repeat("k", 257) },
		"value 1025":    func(e *EvidenceEvent) { e.Value = strings.Repeat("v", 1025) },
		"component 129": func(e *EvidenceEvent) { e.Component = strings.Repeat("c", 129) },
		"revision 257":  func(e *EvidenceEvent) { e.Revision = strings.Repeat("x", 257) },
		"flag 257":      func(e *EvidenceEvent) { e.Flag.FlagName = strings.Repeat("f", 257) },
		"old 513":       func(e *EvidenceEvent) { e.Flag.OldValue = strings.Repeat("o", 513) },
		"new 513":       func(e *EvidenceEvent) { e.Flag.NewValue = strings.Repeat("n", 513) },
	} {
		ev := ok
		flag := *ok.Flag
		ev.Flag = &flag
		ev.RowID = "boundary-" + name
		mut(&ev)
		if _, err := st.AppendEvidenceEvent(ctx, ev); err == nil {
			t.Fatalf("%s must be rejected", name)
		}
	}
	// TS<=0 defaults to store clock; whitespace is trimmed before dedupe.
	ev := EvidenceEvent{RowID: "  ts-default  ", Keyword: " evidence_event_written:x ",
		Value: " v ", Component: " dash ", Revision: " rev "}
	if _, err := st.AppendEvidenceEvent(ctx, ev); err != nil {
		t.Fatalf("ts default append: %v", err)
	}
	items, err := st.ListEvidenceEvents(ctx, 200)
	if err != nil {
		t.Fatalf("list 200: %v", err)
	}
	found := false
	for _, it := range items {
		if it.RowID == "ts-default" {
			found = true
			if it.TS <= 0 || it.Keyword != "evidence_event_written:x" || it.Value != "v" {
				t.Fatalf("normalized row=%+v", it)
			}
		}
	}
	if !found {
		t.Fatal("ts-default row missing")
	}
	if _, err := st.ListEvidenceEvents(ctx, -5); err != nil {
		t.Fatalf("list negative defaults: %v", err)
	}
	// Degraded store rejects writes explicitly.
	st.degraded = "schema_newer"
	if _, err := st.AppendEvidenceEvent(ctx, ev); err == nil {
		t.Fatal("degraded append must fail")
	}
	st.degraded = ""
}

func TestEvidenceRetentionExactCutoffAndStartupDefaults(t *testing.T) {
	ctx := context.Background()
	st, _ := openEvidenceStore(t)
	now := time.Now().UnixMilli()
	atCutoff := EvidenceEvent{RowID: "at-cutoff", Keyword: EvidenceKeywordWritten + ":edge",
		Value: "v", Component: "dash", Revision: "rev-0", TS: now - evidenceRetentionMS}
	if _, err := st.AppendEvidenceEvent(ctx, atCutoff); err != nil {
		t.Fatal(err)
	}
	fresh := atCutoff
	fresh.RowID, fresh.Revision, fresh.TS = "fresh-edge", "rev-1", now
	if _, err := st.AppendEvidenceEvent(ctx, fresh); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM evidence_events WHERE row_id='at-cutoff'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("row exactly at retention cutoff kept n=%d err=%v want 1", n, err)
	}
	// Empty revision defaults to dev; empty flags still writes wiring row.
	if err := st.RecordStartupEvidence(ctx, "comp", "  ", nil); err != nil {
		t.Fatal(err)
	}
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM evidence_events WHERE row_id='wiring:comp' AND revision='dev'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("wiring dev rows=%d err=%v", n, err)
	}
	if err := st.RecordStartupEvidence(ctx, "  ", "rev", nil); err == nil {
		t.Fatal("blank component must be rejected")
	}
}

func TestEvidenceListOrderAndFlagRetentionEdge(t *testing.T) {
	ctx := context.Background()
	st, _ := openEvidenceStore(t)
	now := time.Now().UnixMilli()
	for _, row := range []string{"b-row", "a-row", "c-row"} {
		ev := EvidenceEvent{RowID: row, Keyword: EvidenceKeywordWritten + ":order",
			Value: "v", Component: "dash", Revision: "rev-order", TS: now,
			Flag: &FlagAudit{FlagName: "F_" + row, OldValue: "off", NewValue: "on"}}
		if row == "c-row" {
			ev.TS = now - 1000
		}
		if _, err := st.AppendEvidenceEvent(ctx, ev); err != nil {
			t.Fatal(err)
		}
	}
	items, err := st.ListEvidenceEvents(ctx, 10)
	if err != nil {
		t.Fatalf("list=%v,%v", items, err)
	}
	var order []string
	for _, it := range items {
		if it.Keyword == EvidenceKeywordWritten+":order" {
			order = append(order, it.RowID)
		}
	}
	if len(order) != 3 || order[0] != "b-row" || order[1] != "a-row" || order[2] != "c-row" {
		t.Fatalf("order ts desc,row_id desc: %v", order)
	}
	// Duplicate replay must not overwrite value or duplicate flag_audit.
	dup := EvidenceEvent{RowID: "b-row", Keyword: EvidenceKeywordWritten + ":order",
		Value: "changed", Component: "dash", Revision: "rev-order", TS: now + 5000,
		Flag: &FlagAudit{FlagName: "F_b-row", OldValue: "x", NewValue: "y"}}
	inserted, err := st.AppendEvidenceEvent(ctx, dup)
	if err != nil || inserted {
		t.Fatalf("dup=%v,%v", inserted, err)
	}
	var val, newVal string
	var n int
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT value FROM evidence_events WHERE row_id='b-row'`).Scan(&val); err != nil || val != "v" {
		t.Fatalf("dup overwrote value=%q err=%v", val, err)
	}
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*),MAX(new_value) FROM flag_audit WHERE row_id='b-row'`).Scan(&n, &newVal); err != nil || n != 1 || newVal != "on" {
		t.Fatalf("flag dup n=%d new=%q err=%v", n, newVal, err)
	}
	// Startup with multiple flags: one flag_audit per flag, replay dedupes.
	flags := map[string]string{"BRIDGE_DB_ENABLE": "all", "BRIDGE_DB_WRITE": "off"}
	if err := st.RecordStartupEvidence(ctx, "comp2", "rev-2", flags); err != nil {
		t.Fatal(err)
	}
	if err := st.RecordStartupEvidence(ctx, "comp2", "rev-2", flags); err != nil {
		t.Fatal(err)
	}
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM flag_audit WHERE component='comp2' AND revision='rev-2'`).Scan(&n); err != nil || n != 2 {
		t.Fatalf("startup flag rows=%d err=%v want 2", n, err)
	}
	if err := st.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM evidence_events WHERE component='comp2' AND revision='rev-2'`).Scan(&n); err != nil || n != 3 {
		t.Fatalf("startup evidence rows=%d err=%v want 3", n, err)
	}
}

func TestEvidenceCapPruneAndNegativeTS(t *testing.T) {
	ctx := context.Background()
	st, _ := openEvidenceStore(t)
	now := time.Now().UnixMilli()
	// Seed over-cap rows directly, then one append must prune to the cap.
	tx, err := st.SQL().BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	stmt, err := tx.PrepareContext(ctx, `INSERT INTO evidence_events(row_id,keyword,value,component,revision,ts) VALUES(?,?,?,?,?,?)`)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < evidenceMaxRows+5; i++ {
		if _, err := stmt.ExecContext(ctx, "seed", "evidence_event_written:seed", "v", "dash",
			"rev-seed-"+time.Duration(i).String(), now-int64(evidenceMaxRows+5-i)); err != nil {
			t.Fatal(err)
		}
	}
	_ = stmt.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	ev := EvidenceEvent{RowID: "fresh-cap", Keyword: EvidenceKeywordWritten + ":cap",
		Value: "v", Component: "dash", Revision: "rev-cap", TS: -1}
	if _, err := st.AppendEvidenceEvent(ctx, ev); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := st.SQL().QueryRowContext(ctx, `SELECT COUNT(*) FROM evidence_events`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n > evidenceMaxRows+2 { // + migration marker slack
		t.Fatalf("cap prune count=%d max=%d", n, evidenceMaxRows)
	}
	items, err := st.ListEvidenceEvents(ctx, 1)
	if err != nil || len(items) != 1 || items[0].RowID != "fresh-cap" || items[0].TS <= 0 {
		t.Fatalf("negative TS default/list1=%+v,%v", items, err)
	}
}
