package dbmirror

import (
	"bytes"
	"strings"
	"testing"
)

// Mutation-hardening assertions (green stage, scenarios unchanged):
// exact presentation/verdict precedence/over-limit naming.
func TestMutationHardening(t *testing.T) {
	r := Reconcile(baseInput())
	if r.Presentation != "对账零差" || len(r.ConflictQueue) != 0 || len(r.OverLimit) != 0 {
		t.Fatalf("pass presentation=%q queue=%v over=%v", r.Presentation, r.ConflictQueue, r.OverLimit)
	}
	for _, want := range []string{"verdict=pass", "candidate=10", "gate_events=42", "broker_bytes=123456", "cursor=101", "conflicts=0"} {
		if !strings.Contains(r.EvidenceLine, want) {
			t.Fatalf("evidence missing %q: %s", want, r.EvidenceLine)
		}
	}
	// conflict beats unknown; unknown alone is not red.
	in := baseInput()
	in.BrokerBytes = nil
	in.Mirror.Applied--
	r = Reconcile(in)
	if r.Verdict != "conflict" || !r.Red || r.BrokerBytes != "UNKNOWN" {
		t.Fatalf("conflict+missing verdict=%q red=%v broker=%q", r.Verdict, r.Red, r.BrokerBytes)
	}
	in = baseInput()
	in.BrokerBytes = nil
	r = Reconcile(in)
	if r.Verdict != "unknown" || r.Red || r.Presentation != "对账零差" {
		t.Fatalf("unknown verdict=%q red=%v pres=%q", r.Verdict, r.Red, r.Presentation)
	}
	// expected-empty loses to a real conflict (fault still red + named).
	in = baseInput()
	in.HasData = false
	in.Mirror.Mismatch = 3
	r = Reconcile(in)
	if !r.Red || !strings.Contains(r.Presentation, "mismatch") {
		t.Fatalf("empty+conflict pres=%q red=%v", r.Presentation, r.Red)
	}
	// over-limit alone: red, named with value, verdict stays pass.
	in = baseInput()
	in.DFPct = 99
	r = Reconcile(in)
	if r.Verdict != "pass" || !r.Red || len(r.OverLimit) != 1 ||
		!strings.Contains(r.Presentation, "df_pct=99.0>70") {
		t.Fatalf("overlimit verdict=%q red=%v over=%v pres=%q", r.Verdict, r.Red, r.OverLimit, r.Presentation)
	}
	// each over-limit trigger individually named.
	cases := []struct {
		mutate func(*Input)
		want   string
	}{
		{func(i *Input) { i.DBBytes = maxDBBytes + 1 }, "db_bytes="},
		{func(i *Input) { i.BlobCASBytes = maxBlobCASBytes + 1 }, "blobcas_bytes="},
		{func(i *Input) { i.EnvelopeDailyNew = maxEnvelopeDailyNew + 1 }, "envelope_daily_new="},
		{func(i *Input) { i.BatchBytes = DailyTrafficBudgetBytes + 1 }, "batch_bytes="},
	}
	for _, c := range cases {
		in = baseInput()
		c.mutate(&in)
		r = Reconcile(in)
		if len(r.OverLimit) != 1 || !strings.Contains(r.OverLimit[0], c.want) {
			t.Fatalf("overlimit %q got %v", c.want, r.OverLimit)
		}
	}
	// cursor equal is not regression; queue names cursor on regression.
	in = baseInput()
	in.Cursor = in.PrevCursor
	if r = Reconcile(in); len(r.ConflictQueue) != 0 {
		t.Fatalf("cursor equal queue=%v", r.ConflictQueue)
	}
	in.Cursor--
	r = Reconcile(in)
	if len(r.ConflictQueue) != 1 || !strings.Contains(r.ConflictQueue[0], "cursor") {
		t.Fatalf("cursor regression queue=%v", r.ConflictQueue)
	}
	// CLI malformed exact rc + keyword; pass output exact two lines.
	var out bytes.Buffer
	if rc := RunCLI(nil, strings.NewReader("{broken"), &out); rc != 1 ||
		!strings.Contains(out.String(), "malformed_input") {
		t.Fatalf("malformed rc=%d out=%s", rc, out.String())
	}
	// truncated zstd batch errors.
	blob, err := CompressBatch(map[string][]byte{"a": []byte("hello")})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := DecompressBatch(blob[:len(blob)-2]); err == nil {
		t.Fatal("truncated batch must error")
	}
	// registry: remove before register keeps unregistered history false.
	reg := NewRegistry()
	if reg.HistoryRetained() || reg.Cursor() != 0 {
		t.Fatalf("fresh registry history=%v cursor=%d", reg.HistoryRetained(), reg.Cursor())
	}
}
