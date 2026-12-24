package lanelledger

import "strings"

// Spawn failure_class vocabulary (patch-spec-spawn-coldstart §3, 17 classes).
// This is the single mapping point from a raw spawn/dispatch signal to a
// failure_class: new error codes get a rule here before they ship, nowhere
// else. Legacy coarse classes (task_too_large/model/transport/lease/env/
// blocked) stay valid in normalizeFailureClass for settled-lane evaluation;
// they are not part of the spawn vocabulary.
const (
	FailureEmptyBackend          = "empty_backend"
	FailureSaturatedCap          = "saturated_cap"
	FailureCooldownWait          = "cooldown_wait"
	FailureLeaseExpiring         = "lease_expiring"
	FailureResidentUnhealthy     = "resident_unhealthy"
	FailureMCPTunnelFailed       = "mcp_tunnel_failed"
	FailureCheckoutNotReady      = "checkout_not_ready"
	FailureCapabilityUnavailable = "capability_unavailable"
	FailureCredInjectionMissing  = "cred_injection_missing"
	FailureSupplyExhausted       = "supply_exhausted"
	FailureQueueExhausted        = "queue_exhausted"
	FailureSpawnNoExternal       = "spawn_no_external"
	FailureDelayedLanding        = "delayed_landing"
	FailureModelRateLimited      = "model_rate_limited"
	FailureModelAuthFailed       = "model_auth_failed"
	FailureTaskError             = "task_error"
	FailureUnknown               = "unknown"
)

// SpawnFailureClasses is the full §3 vocabulary, in spec order.
var SpawnFailureClasses = []string{
	FailureEmptyBackend, FailureSaturatedCap, FailureCooldownWait,
	FailureLeaseExpiring, FailureResidentUnhealthy, FailureMCPTunnelFailed,
	FailureCheckoutNotReady, FailureCapabilityUnavailable,
	FailureCredInjectionMissing, FailureSupplyExhausted, FailureQueueExhausted,
	FailureSpawnNoExternal, FailureDelayedLanding, FailureModelRateLimited,
	FailureModelAuthFailed, FailureTaskError, FailureUnknown,
}

var spawnFailureClassSet = func() map[string]bool {
	m := make(map[string]bool, len(SpawnFailureClasses))
	for _, c := range SpawnFailureClasses {
		m[c] = true
	}
	return m
}()

// IsSpawnFailureClass reports whether s is exactly one of the 17 classes.
func IsSpawnFailureClass(s string) bool { return spawnFailureClassSet[s] }

// CountsTowardAttemptLimit reports whether a failure of this class burns the
// task's attempt budget (§3): only task-class failures count, so a supply
// collapse cannot exhaust a task's retries. Legacy task_too_large is task
// class and counts; everything else (infra/external/config/unknown) does not.
func CountsTowardAttemptLimit(class string) bool {
	return class == FailureTaskError || class == "task_too_large"
}

// ClassifySpawnSignal maps one raw spawn/dispatch signal (error code or
// rejected-reason text) to exactly one §3 failure_class. Unmatched and empty
// signals return FailureUnknown explicitly — never "" — so coverage counting
// can distinguish "classified unknown" from "not classified". Rules are
// ordered specific-before-general; e.g. a model 429/503 is matched before the
// bare relay-503 empty-backend rule.
func ClassifySpawnSignal(signal string) string {
	s := strings.ToLower(strings.TrimSpace(signal))
	s = strings.ReplaceAll(s, "-", "_")
	if IsSpawnFailureClass(s) {
		return s
	}
	has := func(needles ...string) bool {
		for _, n := range needles {
			if strings.Contains(s, n) {
				return true
			}
		}
		return false
	}
	switch {
	case has("delayed_landing", "delayed landing"):
		return FailureDelayedLanding
	case has("no_external", "no external", "noext"):
		return FailureSpawnNoExternal
	case has("supply_exhausted", "supply exhausted", "all candidates unavailable", "全候选"):
		return FailureSupplyExhausted
	case has("queue_exhausted", "queue exhausted", "排队预算耗尽"):
		return FailureQueueExhausted
	case has("model_auth", "invalid api key", "invalid_api_key", "鉴权失败") ||
		(has("model") && has("auth failed", "authentication failed", "401")):
		return FailureModelAuthFailed
	case has("429", "rate_limit", "rate limited", "rate_limited", "配额") ||
		(has("model") && has("503", "quota")):
		return FailureModelRateLimited
	case has("mcp_tunnel", "tunnel prepare failed", "wrapper exit"):
		return FailureMCPTunnelFailed
	case has("checkout", "ls_remote", "ls-remote", "missing .git", "no .git"):
		return FailureCheckoutNotReady
	case has("insteadof", "cred_injection", "未注入") ||
		(has("credential helper") && has("missing", "not injected", "absent")):
		return FailureCredInjectionMissing
	case has("capability", "lease token"):
		return FailureCapabilityUnavailable
	case has("saturated"):
		return FailureSaturatedCap
	case has("cooldown"):
		return FailureCooldownWait
	case has("lease expiring", "lease_expiring", "lease expired", "lease_expired"):
		return FailureLeaseExpiring
	case has("unhealthy", "register expired", "registration expired", "探活", "disabled"):
		return FailureResidentUnhealthy
	case has("empty_backend", "empty backend", "空载", "no executor", "no registered", "no backend", "503"):
		return FailureEmptyBackend
	case has("task_error", "task error"):
		return FailureTaskError
	default:
		return FailureUnknown
	}
}
