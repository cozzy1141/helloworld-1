package contextmeter_test

// Fail-first acceptance for T0 context metering. The fixture is a synthetic pi
// session JSONL with all four segments (system, task, tool result, history),
// one repeated tool result, real usage fields, and a compaction event.

import (
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/contextmeter"
)

const fixture = `{"type":"session","id":"s1","cwd":"/x","version":3}
{"type":"model_change","provider":"p","modelId":"m"}
{"type":"message","message":{"role":"system","content":[{"type":"text","text":"SYS"}]}}
{"type":"message","message":{"role":"user","content":[{"type":"text","text":"TASK"}]}}
{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"hello"},{"type":"thinking","thinking":"think"},{"type":"toolCall","id":"t1","name":"bash","arguments":{"cmd":"x"}}],"usage":{"input":10,"output":5,"cacheRead":90,"cacheWrite":0,"totalTokens":105}}}
{"type":"message","message":{"role":"toolResult","toolCallId":"t1","content":[{"type":"text","text":"AAAA"}]}}
{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"again"}],"usage":{"input":20,"output":10,"cacheRead":180,"cacheWrite":0,"totalTokens":210}}}
{"type":"message","message":{"role":"toolResult","toolCallId":"t2","content":[{"type":"text","text":"AAAA"}]}}
{"type":"message","message":{"role":"user","content":[{"type":"text","text":"follow"}]}}
{"type":"compaction","summary":"SUM","tokensBefore":950}
`

func TestMeasureSegmentsRepeatUsageCompaction(t *testing.T) {
	rep, err := contextmeter.Measure(strings.NewReader(fixture), contextmeter.Options{
		Enabled:       true,
		ContextWindow: 1000,
		ReserveTokens: 100,
	})
	if err != nil {
		t.Fatalf("Measure: %v", err)
	}
	seg := map[string]contextmeter.SegmentStat{}
	for _, s := range rep.Segments {
		seg[s.Name] = s
	}
	sys := seg[contextmeter.SegmentSystem]
	if !sys.Known || sys.Bytes != int64(len(`{"type":"text","text":"SYS"}`)) {
		t.Fatalf("system = %+v", sys)
	}
	if got, want := seg[contextmeter.SegmentTask].Bytes, int64(len(`{"type":"text","text":"TASK"}`)); got != want {
		t.Fatalf("task bytes = %d, want %d", got, want)
	}
	if got, want := seg[contextmeter.SegmentToolResult].Bytes, int64(2*len(`{"type":"text","text":"AAAA"}`)); got != want {
		t.Fatalf("tool result bytes = %d, want %d", got, want)
	}
	if got := seg[contextmeter.SegmentAssistantText].Bytes; got != int64(len(`{"type":"text","text":"hello"}`)+len(`{"type":"text","text":"again"}`)) {
		t.Fatalf("assistant text bytes = %d", got)
	}
	if seg[contextmeter.SegmentSummary].Bytes != int64(len("SUM")) {
		t.Fatalf("summary bytes = %d", seg[contextmeter.SegmentSummary].Bytes)
	}

	r := rep.Repeat
	if r.ToolResults != 2 || r.UniqueToolResults != 1 || r.DuplicateOccurrences != 1 || r.DuplicateBytes != 4 {
		t.Fatalf("repeat = %+v", r)
	}
	if r.ConsecutivePrefixPairs != 1 || r.ConsecutivePrefixBytes != 4 {
		t.Fatalf("prefix repeat = %+v", r)
	}

	p := rep.Prompt
	if p.Requests != 2 || p.PromptTokensSum != 300 || p.FinalPromptTokens != 200 || p.MaxPromptTokens != 200 {
		t.Fatalf("prompt = %+v", p)
	}
	if p.ResendMultiple != 1.5 {
		t.Fatalf("resend multiple = %v, want 1.5", p.ResendMultiple)
	}

	c := rep.Compaction
	if c.TriggerTokens != 900 {
		t.Fatalf("trigger = %d, want 900", c.TriggerTokens)
	}
	if c.Conclusion != contextmeter.CompactionTriggered || len(c.Events) != 1 || c.Events[0].TokensBefore != 950 {
		t.Fatalf("compaction = %+v", c)
	}
}

func TestMeasureSystemUnknownWhenNotPersisted(t *testing.T) {
	in := `{"type":"message","message":{"role":"system","content":[{"type":"text","text":""}]}}
{"type":"message","message":{"role":"user","content":[{"type":"text","text":"TASK"}]}}
`
	rep, err := contextmeter.Measure(strings.NewReader(in), contextmeter.Options{Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range rep.Segments {
		if s.Name == contextmeter.SegmentSystem {
			if s.Known {
				t.Fatalf("empty persisted system text must be UNKNOWN, got %+v", s)
			}
			return
		}
	}
	t.Fatal("system segment missing")
}

func TestMeasureNoCompactionEvent(t *testing.T) {
	in := `{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"x"}],"usage":{"input":10,"cacheRead":10}}}
`
	rep, err := contextmeter.Measure(strings.NewReader(in), contextmeter.Options{
		Enabled: true, ContextWindow: 1000, ReserveTokens: 100,
	})
	if err != nil {
		t.Fatal(err)
	}
	if rep.Compaction.Conclusion != contextmeter.CompactionNotTriggered {
		t.Fatalf("compaction = %+v", rep.Compaction)
	}
	if rep.Compaction.DistanceToTrigger != 880 {
		t.Fatalf("distance = %d, want 880", rep.Compaction.DistanceToTrigger)
	}
}

func TestShadowUpperBoundIsEstimateOnly(t *testing.T) {
	text := strings.Repeat("A", 1000)
	in := `{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"a"}],"usage":{"input":10,"cacheRead":10}}}` + "\n" +
		`{"type":"message","message":{"role":"toolResult","content":[{"type":"text","text":"` + text + `"}]}}` + "\n" +
		`{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"b"}],"usage":{"input":10,"cacheRead":10}}}` + "\n" +
		`{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"c"}],"usage":{"input":10,"cacheRead":10}}}` + "\n"
	rep, err := contextmeter.Measure(strings.NewReader(in), contextmeter.Options{Enabled: true, ShadowThresholdTokens: 100})
	if err != nil {
		t.Fatal(err)
	}
	sh := rep.Shadow
	if !sh.Enabled || sh.QualifyingToolResults != 1 {
		t.Fatalf("shadow = %+v", sh)
	}
	if sh.BaselineResentBytes != 2000 || sh.SavedBytesUpper != 1600 || sh.SavedTokensUpper != 400 {
		t.Fatalf("shadow upper = %+v", sh)
	}
}

func TestMeasureDisabledIsZeroOutput(t *testing.T) {
	rep, err := contextmeter.Measure(strings.NewReader("not json at all\n"), contextmeter.Options{})
	if err != nil {
		t.Fatalf("disabled meter must not parse: %v", err)
	}
	if rep.Enabled {
		t.Fatal("zero Options must be disabled")
	}
	if len(rep.Segments) != 0 || len(rep.Metrics(123)) != 0 {
		t.Fatalf("disabled meter produced output: %+v", rep)
	}
}
