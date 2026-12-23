package channelhealth

import (
	"net/http"
	"strings"
)

// FailurePolicy is the classification-derived breaker/transfer policy for one
// failed API response. It is the single place that maps HTTP status codes to
// the consecutive-failure threshold, breaker counting and retry bound, so the
// probe, the shadow decision log and status/decide agree.
type FailurePolicy struct {
	Class         Classification `json:"class"`
	TransferAfter int            `json:"transfer_after"`
	CountBreaker  bool           `json:"count_breaker"`
	MaxAttempts   int            `json:"max_attempts"`
}

// DefaultBoundedAttempts is the total attempt budget for the one bounded
// retry class (504 gateway timeout): first try plus two retries.
const DefaultBoundedAttempts = 3

// ClassifyHTTP maps one HTTP response to its normalized class and policy.
// Rules:
//   - 400 is a request error: recorded, but never counts toward the breaker;
//   - 401/402 (and 403/auth hints) transfer after ONE confirmation;
//   - 429 and 503-family failures transfer after TWO consecutive failures;
//   - 504 keeps the two-failure threshold but gets a bounded in-place retry.
func ClassifyHTTP(status int, body string) FailurePolicy {
	p := FailurePolicy{MaxAttempts: 1}
	if status == http.StatusBadRequest {
		p.Class = ClassBadRequest
		return p
	}
	if status >= 200 && status < 300 {
		p.Class = ClassOK
		return p
	}
	lower := strings.ToLower(body)
	authHint := strings.Contains(lower, "api_key_disabled") || strings.Contains(lower, "payment_required")
	switch {
	case status == http.StatusUnauthorized || status == http.StatusPaymentRequired ||
		status == http.StatusForbidden || authHint:
		p.Class, p.TransferAfter, p.CountBreaker = ClassAuthDisabled, 1, true
	case status == http.StatusRequestTimeout:
		p.Class, p.TransferAfter, p.CountBreaker = ClassTimeout, 2, true
	case status == http.StatusTooManyRequests:
		p.Class, p.TransferAfter, p.CountBreaker = ClassRateLimited, 2, true
	case status == http.StatusGatewayTimeout:
		p.Class, p.TransferAfter, p.CountBreaker = ClassTimeout, 2, true
		p.MaxAttempts = DefaultBoundedAttempts
	case status >= 500:
		p.Class, p.TransferAfter, p.CountBreaker = ClassUpstreamDown, 2, true
	default:
		p.Class, p.TransferAfter, p.CountBreaker = ClassMalformed, 2, true
	}
	return p
}

// TransferAfterForClassification is the stored-state view of the same policy,
// used by the shadow decision log. A zero means the class never transfers.
func TransferAfterForClassification(c Classification) int {
	switch c {
	case ClassAuthDisabled:
		return 1
	case ClassRateLimited, ClassUpstreamDown, ClassTimeout, ClassMalformed:
		return 2
	default:
		return 0
	}
}

// CountsBreakerForClassification reports whether stored evidence of this class
// may increment the breaker. Request errors (400) and non-failure classes do
// not count.
func CountsBreakerForClassification(c Classification) bool {
	switch c {
	case ClassAuthDisabled, ClassRateLimited, ClassUpstreamDown, ClassTimeout, ClassMalformed:
		return true
	default:
		return false
	}
}

// MaxAttemptsForClassification exposes the bounded retry budget in the shadow
// view. Only the timeout class carries a bounded retry.
func MaxAttemptsForClassification(c Classification) int {
	if c == ClassTimeout {
		return DefaultBoundedAttempts
	}
	return 1
}

// UsableBelowThreshold reports whether stored classification evidence is
// non-penalizing: a non-counting request error, or a transient failure below
// its transfer threshold with no cooldown. OK is handled by callers.
func UsableBelowThreshold(cst *ChannelState) bool {
	if cst == nil || cst.CooldownUntilMS != 0 {
		return false
	}
	if cst.Classification == ClassBadRequest {
		return true
	}
	if !CountsBreakerForClassification(cst.Classification) {
		return false
	}
	return cst.ConsecutiveFailures > 0 && cst.ConsecutiveFailures < failureThreshold(cst.Classification)
}
