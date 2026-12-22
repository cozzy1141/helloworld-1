package main

import "strings"

// migrationFailureClass is the unified transient/permanent classification used
// by every migration failure path (same-lease load retry, repo-probe retry, and
// terminal exhaustion/suspend decisions). Keeping the decision here avoids a
// second ad-hoc vocabulary drifting between suspend, retry and fatal surfaces.
type migrationFailureClass string

const (
	migrationFailureTransient migrationFailureClass = "transient"
	migrationFailurePermanent migrationFailureClass = "permanent"
)

type migrationFailureInfo struct {
	Class     migrationFailureClass
	Retryable bool // safe to retry the same lease without waiting for pool recovery
}

// classifyMigrationFailure classifies an error/reason plus optional structured
// code. Permanent/deterministic failures fail closed; transient failures are
// eligible for backoff/suspend/resume. Retryable is only true for explicit
// transport-adapter timeouts/EOF style failures that are safe to retry on the
// same target lease.
func classifyMigrationFailure(reason, code string) migrationFailureInfo {
	rawCode := strings.ToLower(strings.TrimSpace(code))
	text := strings.ToLower(strings.TrimSpace(reason) + " " + rawCode)

	// Structured probe failure classes are already normalized by the probe
	// classifier; translate them once here instead of comparing strings in
	// each caller.
	switch rawCode {
	case credRepoProbeClassMissing, credRepoProbeClassDenied, credRepoProbeClassInvalid:
		return migrationFailureInfo{Class: migrationFailurePermanent}
	case credRepoProbeClassTransient:
		return migrationFailureInfo{Class: migrationFailureTransient}
	}

	// Deterministic / permanent failures: retrying or suspending cannot fix
	// them and would only hide the real error from the lane supervisor.
	for _, needle := range []string{
		"invalid params", "-32602", "protocol_error", "unknown session",
		"repo_probe_missing", "repo_probe_denied", "repo_probe_invalid",
		"dispatch_repo_probe_failed", "migration_off", "migration_disabled",
		"auth_required", "permission_denied", "permission denied",
		"forbidden", "not allowed",
	} {
		if strings.Contains(text, needle) {
			return migrationFailureInfo{Class: migrationFailurePermanent}
		}
	}

	// Transient transport failures that are safe to retry on the same lease.
	for _, needle := range []string{
		"i/o timeout", "等待响应超时", "unexpected eof", "unexpected end of file",
		"connection reset", "use of closed", "broken pipe",
		"context deadline exceeded", "timeout awaiting response",
		"temporary failure",
	} {
		if strings.Contains(text, needle) {
			return migrationFailureInfo{Class: migrationFailureTransient, Retryable: true}
		}
	}

	// Known transient migration/pool conditions (not same-lease retryable).
	for _, needle := range []string{
		"budget_exhausted", "no_alternative_lease", "migration_cooldown",
		"repo_probe_transient", "冷却等不起", "冷却没有随等待缩短",
		"lease lost", "transport_", "abnormal close", "resume_expired",
		"cooldown", "not yet available", "no healthy",
	} {
		if strings.Contains(text, needle) {
			return migrationFailureInfo{Class: migrationFailureTransient}
		}
	}

	// Migration budget/lease exhaustion without a more specific marker is
	// still transient: the fix contract is suspend/backoff, never terminal
	// cancellation. It remains non-retryable on the same dead lease.
	return migrationFailureInfo{Class: migrationFailureTransient}
}

func isTransientMigrationFailure(reason, code string) bool {
	return classifyMigrationFailure(reason, code).Class == migrationFailureTransient
}
