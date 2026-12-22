package diskalert

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func write(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func event(t *testing.T, root, name, payload string) {
	t.Helper()
	write(t, filepath.Join(root, LaneID, name), []byte(payload))
}

func watermark(t *testing.T, state string, seq int) {
	t.Helper()
	write(t, filepath.Join(state, "lane-inbox-wake.json"),
		[]byte(`{"v":1,"lanes":{"`+LaneID+`":{"max_seq":`+strconv.Itoa(seq)+`}}}`))
}

func TestReadCriticalFreshWithUnacked(t *testing.T) {
	state := t.TempDir()
	inbox := filepath.Join(state, "lane-inbox")
	now := time.Date(2026, 12, 22, 3, 0, 0, 0, time.UTC)
	event(t, inbox, "5-blocked-20261222T025500Z.json", `{
  "v":1,"lane_id":"disk-watermark-alerts","seq":5,"kind":"blocked",
  "marker":"DISK-WATERMARK-CRITICAL-ALERT","summary":"disk critical",
  "free_bytes":3006477107,"free_gib":2.8,"ts":"2026-12-22T02:55:00Z"}`)
	watermark(t, state, 3)

	st := Read(inbox, now)
	if st.State != StateCritical || st.Freshness != FreshnessFresh {
		t.Fatalf("state/freshness = %s/%s, want critical/fresh: %+v", st.State, st.Freshness, st)
	}
	if st.AgeS == nil || *st.AgeS != 300 {
		t.Fatalf("age_s = %v, want 300", st.AgeS)
	}
	if st.Unacked == nil || *st.Unacked != 2 {
		t.Fatalf("unacked = %v, want 2", st.Unacked)
	}
	if st.FreeBytes == nil || *st.FreeBytes != 3006477107 {
		t.Fatalf("free_bytes = %v", st.FreeBytes)
	}
	if st.FreeGiB == nil || *st.FreeGiB != 2.8 {
		t.Fatalf("free_gib = %v", st.FreeGiB)
	}
	if st.LatestAtMS == nil || *st.LatestAtMS != now.Add(-5*time.Minute).UnixMilli() {
		t.Fatalf("latest_at_ms = %v", st.LatestAtMS)
	}
}

func TestReadMissingRootIsUnknownNotZero(t *testing.T) {
	state := t.TempDir()
	st := Read(filepath.Join(state, "absent"), time.Unix(1700000000, 0))
	if st.State != StateNoData || st.Freshness != FreshnessUnknown {
		t.Fatalf("state/freshness = %s/%s, want no_data/unknown", st.State, st.Freshness)
	}
	if st.AgeS != nil || st.FreeBytes != nil || st.FreeGiB != nil ||
		st.Unacked != nil || st.Watermark != nil || st.MaxSeq != nil {
		t.Fatalf("missing evidence must be nil, got %+v", st)
	}
}

func TestReadStaleCriticalStillSurfaced(t *testing.T) {
	state := t.TempDir()
	inbox := filepath.Join(state, "lane-inbox")
	now := time.Date(2026, 12, 22, 3, 0, 0, 0, time.UTC)
	event(t, inbox, "1-blocked-20261222T010000Z.json",
		`{"seq":1,"kind":"blocked","marker":"DISK-WATERMARK-CRITICAL-ALERT"}`)
	st := Read(inbox, now)
	if st.State != StateCritical {
		t.Fatalf("state = %s, want critical", st.State)
	}
	if st.Freshness != FreshnessStale {
		t.Fatalf("freshness = %s, want stale", st.Freshness)
	}
	if st.AgeS == nil || *st.AgeS != 2*3600 {
		t.Fatalf("age_s = %v, want 7200", st.AgeS)
	}
}

func TestReadMalformedPayloadKeepsFilenameWake(t *testing.T) {
	state := t.TempDir()
	inbox := filepath.Join(state, "lane-inbox")
	now := time.Date(2026, 12, 22, 3, 0, 0, 0, time.UTC)
	event(t, inbox, "2-blocked-20261222T025900Z.json", `{not json`)
	st := Read(inbox, now)
	if st.State != StateCritical {
		t.Fatalf("state = %s, want critical from filename kind", st.State)
	}
	if st.Freshness != FreshnessFresh {
		t.Fatalf("freshness = %s, want fresh from filename ts", st.Freshness)
	}
	if !strings.Contains(st.Error, "parse payload") {
		t.Fatalf("error = %q, want parse payload", st.Error)
	}
	if st.Marker != "" || st.FreeGiB != nil {
		t.Fatalf("malformed payload must not invent fields: %+v", st)
	}
}

func TestReadFutureTSIsUnknownAge(t *testing.T) {
	state := t.TempDir()
	inbox := filepath.Join(state, "lane-inbox")
	now := time.Date(2026, 12, 22, 3, 0, 0, 0, time.UTC)
	event(t, inbox, "1-blocked-20261222T040000Z.json", `{"seq":1,"kind":"blocked"}`)
	st := Read(inbox, now)
	if st.Freshness != FreshnessUnknown || st.AgeS != nil {
		t.Fatalf("future ts must be unknown with nil age, got %+v", st)
	}
	if !strings.Contains(st.Error, "future") {
		t.Fatalf("error = %q, want future ts note", st.Error)
	}
}

func TestReadRealZeroIsKept(t *testing.T) {
	state := t.TempDir()
	inbox := filepath.Join(state, "lane-inbox")
	now := time.Date(2026, 12, 22, 3, 0, 0, 0, time.UTC)
	event(t, inbox, "1-blocked-20261222T025900Z.json",
		`{"seq":1,"kind":"blocked","free_bytes":0,"free_gib":0}`)
	st := Read(inbox, now)
	if st.FreeBytes == nil || *st.FreeBytes != 0 || st.FreeGiB == nil || *st.FreeGiB != 0 {
		t.Fatalf("a measured 0 must stay a pointer, got %+v", st)
	}
}

func TestReadCorruptWatermarkIsUnknown(t *testing.T) {
	state := t.TempDir()
	inbox := filepath.Join(state, "lane-inbox")
	now := time.Date(2026, 12, 22, 3, 0, 0, 0, time.UTC)
	event(t, inbox, "4-blocked-20261222T025900Z.json", `{"seq":4,"kind":"blocked"}`)
	write(t, filepath.Join(state, "lane-inbox-wake.json"), []byte(`{broken`))
	st := Read(inbox, now)
	if !st.Baseline {
		t.Fatalf("baseline = false, want true for corrupt watermark")
	}
	if st.Watermark != nil || st.Unacked != nil {
		t.Fatalf("corrupt watermark must leave watermark/unacked nil, got %+v", st)
	}
	if st.MaxSeq == nil || *st.MaxSeq != 4 {
		t.Fatalf("max_seq = %v, want 4", st.MaxSeq)
	}
}
