package main

import (
	"strings"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/proto"
)

// G1 (2026-12-25): generic pre-session steps (config push, pi cred refs,
// cred refresh, capability issuance, env upload) previously went through
// handleStepError only: deterministic failures got no short breaker and no
// pool expansion, so a single candidate went straight fatal and a poison
// candidate was never breaker-filtered on re-selection. The fix needs a
// global/local split first: global errors (bad manifest/config, broker
// policy, unresolved cred ref in config) cannot be fixed by probing every
// backend and must stay named fatal without burning the pool; local errors
// (lease permission/disk/read-only, stale executor, stale lease token) are
// candidate defects and take the established deterministic path: short
// spawn breaker + pool expansion + backoff instead of terminal. Unknown
// defaults to local, matching artifact-failure handling: switching candidate
// is recoverable, a bare fatal is not.

type genericStepScope int

const (
	genericScopeUnknown genericStepScope = iota
	genericScopeLocal
	genericScopeGlobal
)

func (s genericStepScope) String() string {
	switch s {
	case genericScopeLocal:
		return "local"
	case genericScopeGlobal:
		return "global"
	default:
		return "unknown"
	}
}

// genericStepCodes are the errCodes routed through handleGenericStepFailure.
// Their breaker entries must be deterministic-filtered on re-selection.
func genericStepCode(code string) bool {
	switch strings.TrimSpace(code) {
	case "agent_config_invalid", "pi_cred_ref_failed", "cred_refresh_failed",
		"cred_refresh_unverified", "capability_unavailable", "env_upload_failed",
		proto.CredSpawnRejected:
		return true
	}
	return false
}

func classifyGenericStepFailure(errCode string, err error) genericStepScope {
	if err == nil {
		return genericScopeUnknown
	}
	// Executor rejecting the credential is a stale-executor (lease-local)
	// defect, never a global policy verdict.
	if errCode == proto.CredSpawnRejected || client.IsCredSpawnRejected(err) {
		return genericScopeLocal
	}
	msg := strings.ToLower(err.Error())
	has := func(needles ...string) bool {
		for _, n := range needles {
			if strings.Contains(msg, n) {
				return true
			}
		}
		return false
	}
	// Global first: a manifest/policy needle wins even if the text also
	// mentions a path or permission, because re-probing cannot fix it.
	if has(
		"manifest invalid", "invalid manifest", "config invalid", "invalid config",
		"unknown field", "清单中没有", "清单里没有", "未声明",
		"repo-not-allowed", "repo not allowed", "grant scope", "scope mismatch",
		"unknown repo", "broker not configured", "capability broker config",
		"cred ref unresolved", "unresolved cred", "provider key missing",
		"invalid env name", "invalid environment variable",
	) {
		return genericScopeGlobal
	}
	if has(
		"permission denied", "operation not permitted", "read-only",
		"no space left", "disk quota", "enospc", "空间不足",
		"version_stale", "stale_no_updater", "lease token stale", "token stale",
		"admin socket missing", "executor rejected", "mkdir", "write config",
		"upload env", "upload failed", "not a directory", "is a directory",
	) {
		return genericScopeLocal
	}
	return genericScopeUnknown
}

// handleGenericStepFailure is the single failure path for generic steps.
// Transient transport errors keep the established transient path. Global
// errors go terminal immediately (local fallback only where the step spec
// already allows it) with no breaker and no pool burn. Local/unknown
// errors open the short spawn breaker and expand the pool via the
// deterministic failover path, backoff-retrying instead of fatal when the
// candidate is the only/last one.
func (r *acpRunner) handleGenericStepFailure(target preflight.Target, err error, errCode string, targets []preflight.Target, i int, spec stepSpec) ([]preflight.Target, stepResult) {
	if errCode == proto.CredSpawnRejected || client.IsCredSpawnRejected(err) {
		r.credSpawnRefused = true
		errCode, spec = proto.CredSpawnRejected, credSpawnStep
	}
	if strings.TrimSpace(errCode) == "" {
		errCode = "dispatch_step_failed"
	}
	stage := spec.stage
	if stage == "" {
		stage = "spawn"
	}
	if cause := r.spawnBudgetCause(); cause != nil {
		return targets, r.spawnBudgetExhaustedResult(stage, target.Backend.Name, spec.nextLabel, cause, "spawn_budget_exhausted")
	}
	if isTransientSpawnError(err) {
		return targets, r.handleStepError(target, err, errCode, i, len(targets), spec)
	}
	scope := classifyGenericStepFailure(errCode, err)
	r.logf("GENERIC-STEP-FAIL trace=%s backend=%s code=%s scope=%s err=%v",
		r.spawnTrace(), target.Backend.Name, errCode, scope, err)
	if scope == genericScopeGlobal {
		// Force the terminal branch of handleStepError (i == last) so a
		// global error never probes the rest of the pool; local-fallback
		// and fail-closed semantics stay exactly as the step spec defines.
		return targets, r.handleStepError(target, err, errCode, len(targets)-1, len(targets), spec)
	}
	return r.handleDeterministicSpawnFailure(target, err, errCode, stage,
		"generic_step_backoff", "generic_step_failover", "GENERIC", spec.nextLabel, targets, i)
}
