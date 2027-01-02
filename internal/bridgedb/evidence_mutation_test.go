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
