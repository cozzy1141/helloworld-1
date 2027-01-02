package dbmirror

import (
	"bytes"
	"strings"
	"testing"
)

func ptr(v int64) *int64 { return &v }

func baseInput() Input {
	c := Counts{Candidate: 10, Applied: 8, Unknown: 1, Skipped: 1, Mismatch: 0, GateEvents: 42}
	return Input{Source: c, Mirror: c, BrokerBytes: ptr(123456), HasData: true,
		PrevCursor: 100, Cursor: 101, BatchBytes: 4096, DFPct: 42,
		DBBytes: 1 << 30, BlobCASBytes: 1 << 29, EnvelopeDailyNew: 12}
}

// S1 happy: five counts + gate_events zero diff, evidence keyword line.
func TestReconcileZeroDiffPass(t *testing.T) {
	r := Reconcile(baseInput())
	if r.Verdict != "pass" || r.Red || r.AutoAdjudicated {
		t.Fatalf("verdict=%q red=%v auto=%v", r.Verdict, r.Red, r.AutoAdjudicated)
	}
	for k, d := range r.Diffs {
		if d != 0 {
			t.Fatalf("diff %s=%d want 0", k, d)
		}
	}
	if len(r.Diffs) != 6 {
		t.Fatalf("diff dims=%d want 6 (five+gate_events)", len(r.Diffs))
	}
	if !strings.Contains(r.EvidenceLine, EvidenceKeyword) || EvidenceKeyword != "db_hub_mirror_reconcile" {
		t.Fatalf("evidence line missing keyword: %q", r.EvidenceLine)
	}
	if r.BrokerBytes != "123456" {
		t.Fatalf("broker bytes=%q", r.BrokerBytes)
	}
	// S6 behavior: keeper one line names counts + broker bytes.
	if !strings.Contains(r.KeeperLine, "候选10") || !strings.Contains(r.KeeperLine, "gate_events42") ||
		!strings.Contains(r.KeeperLine, "broker_bytes=123456") {
		t.Fatalf("keeper line not pointable: %q", r.KeeperLine)
	}
}

// S3 error: diff>0 named into conflict queue, never auto-adjudicated.
func TestReconcileDiffGoesToConflictQueue(t *testing.T) {
	in := baseInput()
	in.Mirror.Applied = 7
	in.Mirror.GateEvents = 40
	r := Reconcile(in)
	if r.Verdict != "conflict" || !r.Red || r.AutoAdjudicated {
		t.Fatalf("verdict=%q red=%v auto=%v", r.Verdict, r.Red, r.AutoAdjudicated)
	}
	joined := strings.Join(r.ConflictQueue, ",")
	if !strings.Contains(joined, "applied") || !strings.Contains(joined, "gate_events") {
		t.Fatalf("conflict queue missing dims: %v", r.ConflictQueue)
	}
	if r.Diffs["applied"] != 1 || r.Diffs["gate_events"] != 2 {
		t.Fatalf("diffs=%v", r.Diffs)
	}
}

// S3: broker metrics unreadable => UNKNOWN, never 0.
func TestBrokerMissingIsUnknownNotZero(t *testing.T) {
	in := baseInput()
	in.BrokerBytes = nil
	r := Reconcile(in)
	if r.BrokerBytes != "UNKNOWN" || r.Verdict != "unknown" {
		t.Fatalf("broker=%q verdict=%q", r.BrokerBytes, r.Verdict)
	}
	if strings.Contains(r.KeeperLine, "broker_bytes=0") {
		t.Fatalf("missing filled 0: %q", r.KeeperLine)
	}
}

// S2 boundary: empty batch, cursor regression, traffic budget edge.
func TestBoundaries(t *testing.T) {
	in := baseInput()
	in.BatchBytes = 0
	in.Cursor = in.PrevCursor
	if r := Reconcile(in); r.Verdict != "pass" {
		t.Fatalf("empty batch verdict=%q", r.Verdict)
	}
	in.Cursor = in.PrevCursor - 1
	if r := Reconcile(in); r.Verdict != "conflict" || len(r.ConflictQueue) == 0 {
		t.Fatalf("cursor regression verdict=%q queue=%v", r.Verdict, r.ConflictQueue)
	}
	in = baseInput()
	in.BatchBytes = DailyTrafficBudgetBytes
	if r := Reconcile(in); len(r.OverLimit) != 0 {
		t.Fatalf("at budget overlimit=%v", r.OverLimit)
	}
	in.BatchBytes = DailyTrafficBudgetBytes + 1
	if r := Reconcile(in); len(r.OverLimit) == 0 || !r.Red {
		t.Fatalf("over budget overlimit=%v red=%v", r.OverLimit, r.Red)
	}
	if DailyTrafficBudgetBytes != 2_000_000 {
		t.Fatalf("budget=%d want 2000000 (0.02%% of 10GB)", DailyTrafficBudgetBytes)
	}
}

// Overlimit machine judge: df>70 / blobcas>1G / DB>2G / envelope日增>500, exact edge not over.
func TestOverLimitThresholds(t *testing.T) {
	in := baseInput()
	in.DFPct, in.DBBytes, in.BlobCASBytes, in.EnvelopeDailyNew = 70, 2_000_000_000, 1_000_000_000, 500
	if r := Reconcile(in); len(r.OverLimit) != 0 {
		t.Fatalf("exact thresholds overlimit=%v", r.OverLimit)
	}
	in.DFPct, in.DBBytes, in.BlobCASBytes, in.EnvelopeDailyNew = 70.1, 2_000_000_001, 1_000_000_001, 501
	r := Reconcile(in)
	if len(r.OverLimit) != 4 || !r.Red {
		t.Fatalf("overlimit=%v red=%v", r.OverLimit, r.Red)
	}
}

// S8 presentation: expected no-data neutral, no Error; fault red with numbers.
func TestPresentation(t *testing.T) {
	in := baseInput()
	in.HasData = false
	r := Reconcile(in)
	if r.Red || strings.Contains(r.Presentation, "Error") || r.Presentation == "" {
		t.Fatalf("empty presentation=%q red=%v", r.Presentation, r.Red)
	}
	in.HasData = true
	in.Mirror.Candidate++
	r = Reconcile(in)
	if !r.Red || !strings.Contains(r.Presentation, "candidate") {
		t.Fatalf("fault presentation=%q red=%v", r.Presentation, r.Red)
	}
}

// S1/S2: whole-batch zstd, one frame, roundtrip, repetitive data compresses.
func TestCompressBatchWholeBatchZstd(t *testing.T) {
	files := map[string][]byte{
		"task-table.json": bytes.Repeat([]byte(`{"id":"row","state":"ready"}`), 400),
		"envelope.json":   bytes.Repeat([]byte(`{"verdict":"blue"}`), 200),
	}
	blob, err := CompressBatch(files)
	if err != nil {
		t.Fatal(err)
	}
	if len(blob) < 4 || !bytes.Equal(blob[:4], []byte{0x28, 0xb5, 0x2f, 0xfd}) {
		t.Fatalf("not zstd frame magic: % x", blob[:4])
	}
	raw := 0
	for _, v := range files {
		raw += len(v)
	}
	if len(blob)*2 >= raw {
		t.Fatalf("batch not compressed: %d vs raw %d", len(blob), raw)
	}
	back, err := DecompressBatch(blob)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range files {
		if !bytes.Equal(back[k], v) {
			t.Fatalf("roundtrip mismatch %s", k)
		}
	}
	empty, err := CompressBatch(map[string][]byte{})
	if err != nil {
		t.Fatal(err)
	}
	back, err = DecompressBatch(empty)
	if err != nil || len(back) != 0 {
		t.Fatalf("empty batch back=%v err=%v", back, err)
	}
	if _, err := DecompressBatch([]byte("not-zstd")); err == nil {
		t.Fatal("garbage batch must error, no side effect")
	}
}

// S7 lifecycle: register/remove retains history/restore resumes cursor.
func TestRegistryLifecycle(t *testing.T) {
	reg := NewRegistry()
	if reg.State() != "unregistered" {
		t.Fatalf("state=%q", reg.State())
	}
	reg.Register("keeper")
	if reg.State() != "active" {
		t.Fatalf("state=%q", reg.State())
	}
	reg.Remove("main-session")
	if reg.State() != "removed" || !reg.HistoryRetained() {
		t.Fatalf("state=%q history=%v", reg.State(), reg.HistoryRetained())
	}
	reg.Restore(777)
	if reg.State() != "active" || reg.Cursor() != 777 {
		t.Fatalf("state=%q cursor=%d", reg.State(), reg.Cursor())
	}
}

// S5 regression/property: mirror is read-only — Reconcile never mutates input;
// verdict pass iff all diffs zero and broker present and cursor not regressed.
func TestReconcilePropertyTable(t *testing.T) {
	for _, delta := range []int64{-2, -1, 0, 1, 2} {
		in := baseInput()
		in.Mirror.Skipped += delta
		before := in
		r := Reconcile(in)
		if in != before {
			t.Fatal("input mutated (mirror write-back)")
		}
		if delta == 0 && r.Verdict != "pass" {
			t.Fatalf("delta0 verdict=%q", r.Verdict)
		}
		if delta != 0 && r.Verdict != "conflict" {
			t.Fatalf("delta%d verdict=%q", delta, r.Verdict)
		}
	}
}

// S4 wiring: CLI caller exit codes + keeper/evidence lines.
func TestRunCLI(t *testing.T) {
	good := `{"source":{"candidate":1,"applied":1,"unknown":0,"skipped":0,"mismatch":0,"gate_events":3},` +
		`"mirror":{"candidate":1,"applied":1,"unknown":0,"skipped":0,"mismatch":0,"gate_events":3},` +
		`"broker_bytes":99,"has_data":true,"prev_cursor":1,"cursor":2,"batch_bytes":10,"df_pct":10,` +
		`"db_bytes":10,"blobcas_bytes":10,"envelope_daily_new":1}`
	var out bytes.Buffer
	if rc := RunCLI(nil, strings.NewReader(good), &out); rc != 0 {
		t.Fatalf("rc=%d out=%s", rc, out.String())
	}
	if !strings.Contains(out.String(), EvidenceKeyword) {
		t.Fatalf("cli out missing evidence keyword: %s", out.String())
	}
	out.Reset()
	bad := strings.Replace(good, `"gate_events":3},"broker_bytes"`, `"gate_events":2},"broker_bytes"`, 1)
	if rc := RunCLI(nil, strings.NewReader(bad), &out); rc != 2 {
		t.Fatalf("conflict rc=%d out=%s", rc, out.String())
	}
	out.Reset()
	unk := strings.Replace(good, `"broker_bytes":99`, `"broker_bytes":null`, 1)
	if rc := RunCLI(nil, strings.NewReader(unk), &out); rc != 3 || !strings.Contains(out.String(), "UNKNOWN") {
		t.Fatalf("unknown rc=%d out=%s", rc, out.String())
	}
	out.Reset()
	if rc := RunCLI(nil, strings.NewReader("{broken"), &out); rc == 0 {
		t.Fatalf("broken json rc=0 out=%s", out.String())
	}
}
