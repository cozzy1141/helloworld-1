package lanelledger

import "testing"

func TestSuccDelay(t *testing.T) {
	// no samples -> UNKNOWN no denominator
	if v := JudgeSuccessorDelay(nil, 0, 1000); v.Verdict != "UNKNOWN" {
		t.Fatalf("empty=%+v", v)
	}
	// claimed+external within window -> PASS, latency recorded
	v := JudgeSuccessorDelay([]SuccDelaySample{{EnqueuedMS: 0, ClaimedMS: 60000, ExternalMS: 120000}}, 0, 200000)
	if v.Verdict != "PASS" || v.MaxLatencyMS == nil || *v.MaxLatencyMS != 120000 {
		t.Fatalf("pass=%+v", v)
	}
	// pending within window -> UNKNOWN
	v = JudgeSuccessorDelay([]SuccDelaySample{{EnqueuedMS: 0}}, 0, 100000)
	if v.Verdict != "UNKNOWN" || v.Pending != 1 {
		t.Fatalf("pending=%+v", v)
	}
	// unclaimed past window -> FAIL
	v = JudgeSuccessorDelay([]SuccDelaySample{{EnqueuedMS: 0}}, 0, DefaultSuccDelayWindowMS+1)
	if v.Verdict != "FAIL" || v.Failed != 1 {
		t.Fatalf("timeout=%+v", v)
	}
	// claimed but no external past window -> FAIL
	v = JudgeSuccessorDelay([]SuccDelaySample{{EnqueuedMS: 0, ClaimedMS: 1000}}, 0, DefaultSuccDelayWindowMS+1)
	if v.Verdict != "FAIL" {
		t.Fatalf("claimed-noext=%+v", v)
	}
	// external but latency over window -> FAIL
	v = JudgeSuccessorDelay([]SuccDelaySample{{EnqueuedMS: 0, ClaimedMS: 1000, ExternalMS: DefaultSuccDelayWindowMS + 1}}, 0, DefaultSuccDelayWindowMS+2)
	if v.Verdict != "FAIL" {
		t.Fatalf("slow=%+v", v)
	}
	// invalid timestamps -> UNKNOWN not PASS
	v = JudgeSuccessorDelay([]SuccDelaySample{{EnqueuedMS: 100, ExternalMS: 50}}, 0, 1000)
	if v.Verdict != "UNKNOWN" {
		t.Fatalf("invalid=%+v", v)
	}
}
