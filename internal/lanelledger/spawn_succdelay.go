package lanelledger

import "fmt"

// Successor ticket consumption delay judge: enqueue -> claim -> new
// external within window. Timeout FAIL, pending within window UNKNOWN,
// missing/invalid evidence UNKNOWN never 0/PASS.

const DefaultSuccDelayWindowMS = 30 * 60 * 1000

type SuccDelaySample struct {
	EnqueuedMS int64
	ClaimedMS  int64 // 0 = not claimed
	ExternalMS int64 // 0 = no new external yet
}

type SuccDelayVerdict struct {
	JudgeVerdict
	MaxLatencyMS *int64 `json:"max_latency_ms,omitempty"`
}

func JudgeSuccessorDelay(samples []SuccDelaySample, windowMS, nowMS int64) SuccDelayVerdict {
	if windowMS <= 0 {
		windowMS = DefaultSuccDelayWindowMS
	}
	if len(samples) == 0 {
		return SuccDelayVerdict{JudgeVerdict: JudgeVerdict{Verdict: "UNKNOWN", Reason: "no successor tickets (no denominator)"}}
	}
	v := SuccDelayVerdict{JudgeVerdict: JudgeVerdict{Verdict: "PASS"}}
	invalid := 0
	for _, s := range samples {
		if s.EnqueuedMS < 0 || (s.ClaimedMS != 0 && s.ClaimedMS < s.EnqueuedMS) || (s.ExternalMS != 0 && s.ExternalMS < s.EnqueuedMS) {
			invalid++
			continue
		}
		if s.ExternalMS != 0 {
			lat := s.ExternalMS - s.EnqueuedMS
			if v.MaxLatencyMS == nil || lat > *v.MaxLatencyMS {
				l := lat
				v.MaxLatencyMS = &l
			}
			if lat > windowMS {
				v.Failed++
			}
			continue
		}
		if nowMS-s.EnqueuedMS > windowMS {
			v.Failed++
		} else {
			v.Pending++
		}
	}
	switch {
	case v.Failed > 0:
		v.Verdict = "FAIL"
		v.Reason = fmt.Sprintf("successor delay>%dms failed=%d", windowMS, v.Failed)
	case invalid > 0:
		v.Verdict = "UNKNOWN"
		v.Reason = fmt.Sprintf("invalid successor timestamps=%d", invalid)
	case v.Pending > 0:
		v.Verdict = "UNKNOWN"
		v.Reason = fmt.Sprintf("successor pending within %dms=%d", windowMS, v.Pending)
	default:
		v.Reason = "all successor tickets produced external within window"
	}
	return v
}
