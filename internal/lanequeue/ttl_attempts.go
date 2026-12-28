package lanequeue

import (
	"fmt"
	"strings"
)

// Queued deadline semantics (C5 residual): deadline_ms=0 means the queued
// ticket never expires while waiting (备票长存). A queued deadline exists
// only when explicitly configured (EnqueueRequest.TTL/DeadlineMS or
// Options.DefaultTTL opt-in). Time bounds after claim are anchored
// separately: grant lease (RecoverStale) and dispatched TTL
// (RecoverStaleDispatched), so removing the queued default does not
// remove any post-claim bound.

// ClassifyFailureClass buckets a requeue/failure reason into a stable
// failure_class recorded on the ticket (last_failure_class) so a retry
// is not an identical re-dispatch.
func ClassifyFailureClass(reason string) string {
	lower := strings.ToLower(reason)
	switch {
	case strings.Contains(lower, "unknown") || strings.Contains(lower, "outcome"):
		return "unknown"
	case strings.Contains(lower, "not configured") || strings.Contains(lower, "not_configured"):
		return "not_configured"
	case strings.Contains(lower, "rejected"):
		return "rejected"
	case strings.Contains(lower, "ledger"):
		return "ledger"
	case strings.Contains(lower, "rate limit") || strings.Contains(lower, "rate_limit") || strings.Contains(lower, "429"):
		return "rate_limit"
	case strings.Contains(lower, "lease expired"):
		return "lease_expired"
	case strings.Contains(lower, "ttl expired"):
		return "ttl_expired"
	default:
		return "dispatch_error"
	}
}

// DispatchPrompt returns the prompt actually sent for this attempt. First
// attempts are unchanged. Retries (attempt>1) carry attempt-diff metadata
// (attempt number, previous failure_class and last_error) appended to the
// prompt; the stored ticket prompt is never mutated. Metadata injection
// was chosen over prompt_ref rewriting so the original taskbook reference
// stays intact and auditable.
func DispatchPrompt(t Ticket, maxAttempts int) string {
	if t.Attempts <= 1 {
		return t.Prompt
	}
	if maxAttempts <= 0 {
		maxAttempts = DefaultMaxAttempts
	}
	class := t.LastFailureClass
	if class == "" {
		class = ClassifyFailureClass(t.LastError)
	}
	note := fmt.Sprintf("[retry attempt %d/%d; previous failure_class=%s; last_error=%s; do not repeat the identical approach that failed]",
		t.Attempts, maxAttempts, class, clip(t.LastError, 300))
	if strings.TrimSpace(t.Prompt) == "" {
		return note
	}
	return t.Prompt + "\n\n" + note
}
