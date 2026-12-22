package bridgedb

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func openRetentionTest(t *testing.T, now time.Time) *Store {
	t.Helper()
	s, err := Open(context.Background(), Options{
		Path: filepath.Join(t.TempDir(), "bridge.db"), Role: "test",
		NoRegister: true, Now: func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("open retention test store: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func appendRetentionEvent(t *testing.T, s *Store, level, kind string, occurredAt int64) {
	t.Helper()
	if _, err := s.AppendEvent(context.Background(), EventInput{
		Level: level, Kind: kind, OccurredAt: occurredAt,
	}); err != nil {
		t.Fatalf("append %s/%s: %v", level, kind, err)
	}
}

func eventKinds(t *testing.T, s *Store) []string {
	t.Helper()
	events, err := s.QueryEvents(context.Background(), EventQuery{Limit: 100})
	if err != nil {
		t.Fatalf("query events: %v", err)
	}
	out := make([]string, 0, len(events))
	for _, ev := range events {
		out = append(out, ev.Kind)
	}
	return out
}

func TestPruneEventsAgeTiers(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	ms := func(d time.Duration) int64 { return now.Add(-d).UnixMilli() }

	appendRetentionEvent(t, s, "info", "info-old", ms(40*24*time.Hour))
	appendRetentionEvent(t, s, "debug", "debug-old", ms(31*24*time.Hour))
	appendRetentionEvent(t, s, "warn", "warn-old", ms(40*24*time.Hour))
	appendRetentionEvent(t, s, "error", "error-very-old", ms(100*24*time.Hour))
	appendRetentionEvent(t, s, "info", "info-recent", ms(24*time.Hour))
	appendRetentionEvent(t, s, "warn", "warn-recent", ms(time.Hour))

	res, err := s.PruneEvents(context.Background(), EventRetentionPolicy{
		MaxAgeMS:       DefaultEventRetentionMaxAgeMS,
		MaxSevereAgeMS: DefaultEventRetentionMaxSevereAgeMS,
		MaxRows:        DefaultEventRetentionMaxRows,
	})
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if res.DeletedByAge != 2 || res.DeletedBySevereAge != 1 || res.DeletedByCap != 0 || res.DeletedTotal != 3 || res.Remaining != 3 {
		t.Fatalf("prune result=%+v", res)
	}
	got := strings.Join(eventKinds(t, s), ",")
	if got != "warn-old,info-recent,warn-recent" {
		t.Fatalf("remaining kinds=%s", got)
	}
}

func TestPruneEventsRowCapKeepsNewest(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	for i := 0; i < 5; i++ {
		appendRetentionEvent(t, s, "info", "ev-"+string(rune('a'+i)), now.Add(-time.Duration(5-i)*time.Minute).UnixMilli())
	}
	res, err := s.PruneEvents(context.Background(), EventRetentionPolicy{MaxRows: 2})
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if res.DeletedByAge != 0 || res.DeletedBySevereAge != 0 || res.DeletedByCap != 3 || res.Remaining != 2 {
		t.Fatalf("prune result=%+v", res)
	}
	got := strings.Join(eventKinds(t, s), ",")
	if got != "ev-d,ev-e" {
		t.Fatalf("remaining kinds=%s", got)
	}
}

func TestPruneEventsDryRunThenIdempotent(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	for i := 0; i < 3; i++ {
		appendRetentionEvent(t, s, "info", "old", now.Add(-40*24*time.Hour).UnixMilli())
	}
	policy := EventRetentionPolicy{MaxAgeMS: DefaultEventRetentionMaxAgeMS, MaxRows: DefaultEventRetentionMaxRows, DryRun: true}
	dry, err := s.PruneEvents(context.Background(), policy)
	if err != nil {
		t.Fatalf("dry prune: %v", err)
	}
	if dry.DeletedTotal != 3 || dry.Remaining != 0 || len(eventKinds(t, s)) != 3 {
		t.Fatalf("dry result=%+v remaining=%v", dry, eventKinds(t, s))
	}
	policy.DryRun = false
	first, err := s.PruneEvents(context.Background(), policy)
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if first.DeletedTotal != 3 || first.Remaining != 0 {
		t.Fatalf("first result=%+v", first)
	}
	second, err := s.PruneEvents(context.Background(), policy)
	if err != nil {
		t.Fatalf("second prune: %v", err)
	}
	if second.DeletedTotal != 0 || second.Remaining != 0 {
		t.Fatalf("second result=%+v", second)
	}
	if _, err := s.PruneEvents(context.Background(), EventRetentionPolicy{MaxRows: -1}); err == nil {
		t.Fatal("negative limit accepted")
	}
}

func TestPruneEventsLeavesOtherTablesAlone(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	ctx := context.Background()
	appendRetentionEvent(t, s, "info", "old", now.Add(-40*24*time.Hour).UnixMilli())
	if _, err := s.UpsertProviderStatus(ctx, ProviderStatusInput{
		Provider: "colab", Backend: "colab-a", Kind: "leased", State: "active", HealthOK: true,
	}); err != nil {
		t.Fatalf("provider status: %v", err)
	}
	res, err := s.PruneEvents(ctx, EventRetentionPolicy{MaxAgeMS: DefaultEventRetentionMaxAgeMS})
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if res.DeletedTotal != 1 {
		t.Fatalf("prune result=%+v", res)
	}
	rows, err := s.ListProviderStatus(ctx, "")
	if err != nil || len(rows) != 1 {
		t.Fatalf("provider status after prune rows=%d err=%v", len(rows), err)
	}
}

func insertLaneEvent(t *testing.T, s *Store, lane, kind string, createdAt int64, payload int) {
	t.Helper()
	pad := strings.Repeat("x", payload)
	if _, err := s.SQL().ExecContext(context.Background(),
		`INSERT INTO lane_events(lane_id,kind,from_state,to_state,source,external_id,reason,payload_json,created_at)
		 VALUES(?,?,?,?,?,?,?,?,?)`,
		lane, kind, "a", "b", "test", "ext", "reason", `{"pad":"`+pad+`"}`, createdAt); err != nil {
		t.Fatalf("insert lane_event: %v", err)
	}
}

func TestPruneLaneEventsAgeCapDryRunIdempotent(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	oldMS := now.Add(-40 * 24 * time.Hour).UnixMilli()
	for i := 0; i < 3; i++ {
		insertLaneEvent(t, s, "old", "transition", oldMS+int64(i), 100)
	}
	for i := 0; i < 5; i++ {
		insertLaneEvent(t, s, "recent", "tick", now.Add(-time.Duration(5-i)*time.Minute).UnixMilli(), 100)
	}
	policy := LaneEventRetentionPolicy{
		MaxAgeMS: DefaultLaneEventRetentionMaxAgeMS, MaxRows: 3, DryRun: true,
	}
	dry, err := s.PruneLaneEvents(context.Background(), policy)
	if err != nil {
		t.Fatalf("dry prune lane_events: %v", err)
	}
	if dry.DeletedByAge != 3 || dry.DeletedByCap != 2 || dry.DeletedTotal != 5 || dry.Remaining != 3 || dry.BytesEstimated <= 0 {
		t.Fatalf("dry result=%+v", dry)
	}
	var n int
	if err := s.SQL().QueryRow(`SELECT COUNT(*) FROM lane_events`).Scan(&n); err != nil || n != 8 {
		t.Fatalf("dry changed rows n=%d err=%v", n, err)
	}
	policy.DryRun = false
	first, err := s.PruneLaneEvents(context.Background(), policy)
	if err != nil {
		t.Fatalf("prune lane_events: %v", err)
	}
	if first.DeletedTotal != 5 || first.Remaining != 3 {
		t.Fatalf("first result=%+v", first)
	}
	rows, err := s.SQL().Query(`SELECT lane_id FROM lane_events ORDER BY created_at ASC`)
	if err != nil {
		t.Fatalf("query remaining: %v", err)
	}
	defer rows.Close()
	var lanes []string
	for rows.Next() {
		var lane string
		if err := rows.Scan(&lane); err != nil {
			t.Fatal(err)
		}
		lanes = append(lanes, lane)
	}
	if strings.Join(lanes, ",") != "recent,recent,recent" {
		t.Fatalf("remaining lanes=%v", lanes)
	}
	second, err := s.PruneLaneEvents(context.Background(), policy)
	if err != nil || second.DeletedTotal != 0 || second.Remaining != 3 {
		t.Fatalf("second result=%+v err=%v", second, err)
	}
}

func TestPruneLaneInboxAgeCapDryRunIdempotent(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	oldMS := now.Add(-40 * 24 * time.Hour).UnixMilli()
	insert := func(lane string, seq int, at int64, summary string) {
		t.Helper()
		if _, err := s.SQL().Exec(
			`INSERT INTO lane_inbox(lane_id,seq,event_id,kind,summary,created_at)
			 VALUES(?,?,?,?,?,?)`,
			lane, seq, "ev-"+lane+"-"+string(rune('a'+seq)), "done",
			summary, at); err != nil {
			t.Fatalf("insert lane_inbox %s/%d: %v", lane, seq, err)
		}
	}
	for i := 0; i < 3; i++ {
		insert("old", i+1, oldMS+int64(i), strings.Repeat("x", 50))
	}
	for i := 0; i < 5; i++ {
		insert("recent", i+1, now.Add(-time.Duration(5-i)*time.Minute).UnixMilli(), "recent")
	}
	policy := LaneInboxRetentionPolicy{
		MaxAgeMS: DefaultLaneInboxRetentionMaxAgeMS, MaxRows: 3, DryRun: true,
	}
	dry, err := s.PruneLaneInbox(context.Background(), policy)
	if err != nil {
		t.Fatalf("dry prune lane_inbox: %v", err)
	}
	if dry.DeletedByAge != 3 || dry.DeletedByCap != 2 || dry.DeletedTotal != 5 || dry.Remaining != 3 || dry.BytesEstimated <= 0 {
		t.Fatalf("dry result=%+v", dry)
	}
	var n int
	if err := s.SQL().QueryRow(`SELECT COUNT(*) FROM lane_inbox`).Scan(&n); err != nil || n != 8 {
		t.Fatalf("dry changed rows n=%d err=%v", n, err)
	}
	policy.DryRun = false
	first, err := s.PruneLaneInbox(context.Background(), policy)
	if err != nil {
		t.Fatalf("prune lane_inbox: %v", err)
	}
	if first.DeletedTotal != 5 || first.Remaining != 3 {
		t.Fatalf("first result=%+v", first)
	}
	rows, err := s.SQL().Query(`SELECT lane_id, seq FROM lane_inbox ORDER BY seq ASC`)
	if err != nil {
		t.Fatalf("query remaining: %v", err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var lane string
		var seq int
		if err := rows.Scan(&lane, &seq); err != nil {
			t.Fatal(err)
		}
		got = append(got, lane)
	}
	if strings.Join(got, ",") != "recent,recent,recent" {
		t.Fatalf("remaining lanes=%v", got)
	}
	second, err := s.PruneLaneInbox(context.Background(), policy)
	if err != nil || second.DeletedTotal != 0 || second.Remaining != 3 {
		t.Fatalf("second result=%+v err=%v", second, err)
	}
}

func TestCheckpointWALDryRunThenTruncate(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	s := openRetentionTest(t, now)
	for i := 0; i < 80; i++ {
		insertLaneEvent(t, s, "wal-lane", "tick", now.UnixMilli()+int64(i), 2000)
	}
	dry, err := s.CheckpointWAL(context.Background(), "TRUNCATE", true)
	if err != nil {
		t.Fatalf("dry checkpoint: %v", err)
	}
	if dry.WALBytesBefore != dry.WALBytesAfter || dry.BytesFreed != 0 || !dry.DryRun {
		t.Fatalf("dry result=%+v", dry)
	}
	res, err := s.CheckpointWAL(context.Background(), "TRUNCATE", false)
	if err != nil {
		t.Fatalf("checkpoint: %v", err)
	}
	if res.Busy != 0 || res.WALBytesAfter != 0 || res.BytesFreed <= 0 {
		t.Fatalf("checkpoint result=%+v", res)
	}
}
