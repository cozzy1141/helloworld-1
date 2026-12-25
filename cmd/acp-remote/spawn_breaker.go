package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/fslock"
	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/sessionclient"
)

// spawnBreakerTTL is the short breaker for backend-local transient spawn
// failures (for example an executor returning 503 busy while preparing the MCP
// tunnel). It reuses the established minute-level artifact breaker window: the
// failing backend is deprioritized for the next spawn, but the window is short
// enough that the backend is retried automatically instead of being burned.
const spawnBreakerTTL = artifactBreakerTTL

const spawnBreakerVersion = 1

type spawnBreakerEntry struct {
	UntilUnix    int64  `json:"until_unix"`
	MarkedAtUnix int64  `json:"marked_at_unix"`
	TTLSeconds   int64  `json:"ttl_s"`
	Failures     int    `json:"failures"`
	Reason       string `json:"reason"`
	Code         string `json:"error_code,omitempty"`
	InstanceID   string `json:"instance_id,omitempty"`
}

type spawnBreakerState struct {
	Version  int                          `json:"version"`
	Backends map[string]spawnBreakerEntry `json:"backends"`
}

func spawnBreakerPath() string {
	if p := strings.TrimSpace(os.Getenv("BRIDGE_SPAWN_BREAKER")); p != "" {
		return p
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".config", "bridge", "spawn-breaker.json")
	}
	return filepath.Join(os.TempDir(), "bridge-spawn-breaker.json")
}

func readSpawnBreakerLocked(path string) spawnBreakerState {
	st := spawnBreakerState{Version: spawnBreakerVersion, Backends: map[string]spawnBreakerEntry{}}
	raw, err := os.ReadFile(path)
	if err != nil {
		return st
	}
	var loaded spawnBreakerState
	if json.Unmarshal(raw, &loaded) != nil || loaded.Backends == nil {
		return st
	}
	loaded.Version = spawnBreakerVersion
	st.Backends = loaded.Backends
	return st
}

func writeSpawnBreakerLocked(path string, st spawnBreakerState) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp, err := os.CreateTemp(filepath.Dir(path), ".spawn-breaker-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

func pruneSpawnBreaker(st *spawnBreakerState, now time.Time) {
	if st.Backends == nil {
		st.Backends = map[string]spawnBreakerEntry{}
	}
	for name, e := range st.Backends {
		if e.UntilUnix <= now.Unix() {
			delete(st.Backends, name)
		}
	}
}

func spawnBreakerOpen(backend string, now time.Time) (spawnBreakerEntry, bool) {
	backend = strings.TrimSpace(backend)
	if backend == "" {
		return spawnBreakerEntry{}, false
	}
	st := readSpawnBreakerLocked(spawnBreakerPath())
	e, ok := st.Backends[backend]
	if !ok || e.UntilUnix <= now.Unix() {
		return spawnBreakerEntry{}, false
	}
	return e, true
}

// spawnRetryBackoff is driven by the measured consecutive failure count for
// the backend: one dispatch recheck interval per observed failure. Tests set
// BRIDGE_DISPATCH_RECHECK to milliseconds; production defaults to a one-second
// base so a transient 503 recovers promptly without a hard retry cap.
func spawnRetryBackoff(failures int) time.Duration {
	if failures < 1 {
		failures = 1
	}
	base := time.Second
	if v := strings.TrimSpace(os.Getenv("BRIDGE_DISPATCH_RECHECK")); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			base = d
		}
	}
	return base * time.Duration(failures)
}

func markSpawnBreaker(target preflight.Target, errCode string, cause error) (spawnBreakerEntry, error) {
	backend := strings.TrimSpace(target.Backend.Name)
	if backend == "" {
		return spawnBreakerEntry{}, fmt.Errorf("empty backend name")
	}
	reason := strings.TrimSpace(cause.Error())
	if len(reason) > 300 {
		reason = reason[:300] + "…"
	}
	now := time.Now()
	path := spawnBreakerPath()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return spawnBreakerEntry{}, err
	}
	lockF, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return spawnBreakerEntry{}, err
	}
	defer lockF.Close()
	if err := fslock.Lock(lockF, true); err != nil {
		return spawnBreakerEntry{}, err
	}
	defer func() { _ = fslock.Unlock(lockF) }()
	st := readSpawnBreakerLocked(path)
	prev := st.Backends[backend]
	failures := 1
	if prev.Failures > 0 && prev.UntilUnix > now.Unix() {
		failures = prev.Failures + 1
	}
	entry := spawnBreakerEntry{
		UntilUnix:    now.Add(spawnBreakerTTL).Unix(),
		MarkedAtUnix: now.Unix(),
		TTLSeconds:   int64(spawnBreakerTTL / time.Second),
		Failures:     failures,
		Reason:       reason,
		Code:         errCode,
		InstanceID:   targetInstanceID(target),
	}
	pruneSpawnBreaker(&st, now)
	st.Backends[backend] = entry
	if err := writeSpawnBreakerLocked(path, st); err != nil {
		return entry, err
	}
	return entry, nil
}

// deterministicSpawnBreakerCode reports failures that are not transient
// transport/capacity noise but a confirmed backend-local spawn defect
// (checkout cannot become ready, adapter probe deterministically fails, the
// codeg-mcp wrapper cannot be installed/verified). This is the single
// classification point shared by selection filtering, failover expansion and
// decision logging. These entries short-circuit backend selection just like
// the artifact breaker, instead of entering the transient backoff retry loop.
func deterministicSpawnBreakerCode(code string) bool {
	switch strings.TrimSpace(code) {
	case "checkout_not_ready", "agent_probe_failed", "mcp_tunnel_failed":
		return true
	}
	// G1 generic steps: breaker entries are only written for local/unknown
	// scope, so filtering by code never burns a global-error candidate.
	return genericStepCode(code)
}

// handleMCPTunnelFailure is the single failure path for MCP tunnel prepare
// (wrapper upload/install/verify, secret delivery). A wrapper that cannot be
// installed or verified is a path defect of this candidate: open the short
// spawn breaker, switch to the next candidate (reselecting from the full pool
// when the current list is exhausted), and only end in queue exhaustion after
// backoff. It must never terminate with a bare mcp_tunnel fatal while another
// candidate could still carry the lane, and it must never silently continue
// without lane_notify (the 5268 fail-open regression). Transient transport
// errors keep the established transient retry path; an expired spawn budget
// is classified as queue/budget, not as an MCP defect.
func (r *acpRunner) handleMCPTunnelFailure(target preflight.Target, err error, targets []preflight.Target, i int) ([]preflight.Target, stepResult) {
	terr := fmt.Errorf("mcp tunnel prepare failed: %w", err)
	if cause := r.spawnBudgetCause(); cause != nil {
		return targets, r.spawnBudgetExhaustedResult("spawn", target.Backend.Name, mcpTunnelStep.nextLabel, cause, "spawn_budget_exhausted")
	}
	if isTransientSpawnError(terr) {
		return targets, r.handleStepError(target, terr, "mcp_tunnel_failed", i, len(targets), mcpTunnelStep)
	}
	return r.handleDeterministicSpawnFailure(target, terr, "mcp_tunnel_failed",
		"spawn", "mcp_tunnel_backoff", "mcp_tunnel_failover", "MCP", mcpTunnelStep.nextLabel, targets, i)
}

func filterDeterministicSpawnBreakerTargets(targets []preflight.Target, now time.Time) (kept []preflight.Target, skipped []string) {
	for _, t := range targets {
		if e, ok := spawnBreakerOpen(t.Backend.Name, now); ok && deterministicSpawnBreakerCode(e.Code) {
			skipped = append(skipped, fmt.Sprintf("spawn_breaker_open backend=%s until=%s failures=%d code=%s reason=%s",
				t.Backend.Name, time.Unix(e.UntilUnix, 0).UTC().Format(time.RFC3339), e.Failures, e.Code, e.Reason))
			continue
		}
		kept = append(kept, t)
	}
	return kept, skipped
}

func clearSpawnBreaker(backend string) {
	backend = strings.TrimSpace(backend)
	if backend == "" {
		return
	}
	path := spawnBreakerPath()
	if _, err := os.Stat(path); err != nil {
		return
	}
	lockF, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return
	}
	defer lockF.Close()
	if err := fslock.Lock(lockF, true); err != nil {
		return
	}
	defer func() { _ = fslock.Unlock(lockF) }()
	st := readSpawnBreakerLocked(path)
	if _, ok := st.Backends[backend]; !ok {
		return
	}
	delete(st.Backends, backend)
	_ = writeSpawnBreakerLocked(path, st)
}

// filterSpawnBreakerTargets removes targets inside the short transient spawn
// breaker window. The skipped descriptions are appended to rejected/reasons.
func filterSpawnBreakerTargets(targets []preflight.Target, now time.Time) (kept []preflight.Target, skipped []string) {
	for _, t := range targets {
		if e, ok := spawnBreakerOpen(t.Backend.Name, now); ok {
			skipped = append(skipped, fmt.Sprintf("spawn_breaker_open backend=%s until=%s failures=%d code=%s reason=%s",
				t.Backend.Name, time.Unix(e.UntilUnix, 0).UTC().Format(time.RFC3339), e.Failures, e.Code, e.Reason))
			continue
		}
		kept = append(kept, t)
	}
	return kept, skipped
}

// resolveSpawnAlternatives reselects from the full preflight candidate pool
// after a confirmed deterministic backend-local failure opened the short
// spawn breaker. It excludes backends already in tried and any backend whose
// artifact or spawn breaker is open, so an explicit single -backend can still
// fail over to a healthy alternative.
func (r *acpRunner) resolveSpawnAlternatives(tried []preflight.Target) []preflight.Target {
	if r == nil || r.cfg == nil || r.cfg.rt == nil || r.mgr == nil {
		return nil
	}
	seen := make(map[string]bool, len(tried))
	for _, t := range tried {
		seen[t.Backend.Name] = true
	}
	opts := r.opts
	opts.Want = ""
	ctx := r.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	plan, err := preflight.Choose(ctx, r.cfg.rt, r.mgr, opts)
	if err != nil {
		r.logf("SPAWN-BREAKER-RESELECT-ERROR trace=%s err=%v", r.spawnTrace(), err)
		return nil
	}
	now := time.Now()
	var out []preflight.Target
	for _, t := range plan.Ordered {
		name := t.Backend.Name
		if seen[name] {
			continue
		}
		if e, open := artifactBreakerOpen(name, now); open {
			r.logf("ARTIFACT-BREAKER-SKIP trace=%s backend=%s until=%s reason=%s",
				r.cfg.trace, name, time.Unix(e.UntilUnix, 0).UTC().Format(time.RFC3339), e.Reason)
			continue
		}
		if e, open := spawnBreakerOpen(name, now); open {
			r.logf("SPAWN-BREAKER-SKIP trace=%s backend=%s until=%s failures=%d code=%s reason=%s",
				r.cfg.trace, name, time.Unix(e.UntilUnix, 0).UTC().Format(time.RFC3339), e.Failures, e.Code, e.Reason)
			continue
		}
		seen[name] = true
		out = append(out, t)
	}
	return out
}

// failoverDeterministicStep records a confirmed checkout/probe failure in the
// short spawn breaker and appends healthy alternatives to targets. The caller
// then uses the normal handleStepError/stepNext path with the expanded target
// list, so a single explicit backend no longer terminates the whole spawn.
func (r *acpRunner) failoverDeterministicStep(target preflight.Target, err error, errCode string, targets []preflight.Target, i int) []preflight.Target {
	backend := target.Backend.Name
	entry, merr := markSpawnBreaker(target, errCode, err)
	if merr != nil {
		r.logf("SPAWN-BREAKER-ERROR trace=%s backend=%s err=%v", r.spawnTrace(), backend, merr)
	} else {
		r.logf("SPAWN-BREAKER-OPEN trace=%s backend=%s until=%s ttl_s=%d failures=%d code=%s reason=%v",
			r.spawnTrace(), backend, time.Unix(entry.UntilUnix, 0).UTC().Format(time.RFC3339),
			entry.TTLSeconds, entry.Failures, errCode, err)
	}
	now := time.Now()
	kept := append([]preflight.Target(nil), targets[:i+1]...)
	for j := i + 1; j < len(targets); j++ {
		if e, open := spawnBreakerOpen(targets[j].Backend.Name, now); open {
			r.logf("SPAWN-BREAKER-SKIP trace=%s backend=%s until=%s failures=%d code=%s reason=%s",
				r.cfg.trace, targets[j].Backend.Name, time.Unix(e.UntilUnix, 0).UTC().Format(time.RFC3339),
				e.Failures, e.Code, e.Reason)
			continue
		}
		kept = append(kept, targets[j])
	}
	for _, alt := range r.resolveSpawnAlternatives(kept) {
		r.logf("SPAWN-BREAKER-SWITCH trace=%s from=%s to=%s code=%s", r.cfg.trace, backend, alt.Backend.Name, errCode)
		kept = append(kept, alt)
	}
	return kept
}

// waitSpawnBackoff sleeps for the measured backoff while respecting the
// connection-phase wait budget. A zero wait budget means unlimited retries
// (the existing queue-budget convention), bounded only by the run context.
func (r *acpRunner) waitSpawnBackoff(wait time.Duration, stage, errCode, backend string, err error) bool {
	var budget time.Duration
	if r.f != nil {
		budget = r.waitBudget(r.f)
	}
	if budget > 0 {
		now := r.migrationNow()
		if r.transientDeadline.IsZero() {
			r.transientDeadline = now.Add(budget)
		}
		remaining := r.transientDeadline.Sub(now)
		if remaining <= 0 {
			return false
		}
		if wait > remaining {
			wait = remaining
		}
	}
	if wait <= 0 {
		return true
	}
	if !r.migrationSleep(wait) {
		return false
	}
	return true
}

func (r *acpRunner) spawnTrace() string {
	if r != nil && r.cfg != nil {
		return r.cfg.trace
	}
	return ""
}

func (r *acpRunner) transientRetryExhausted(stage, errCode, backend string, err error) stepResult {
	msg := fmt.Sprintf("transient backend failure retry budget exhausted: %v (backend=%s trace=%s)", err, backend, r.spawnTrace())
	r.decisionf(stage, "fail", "dispatch_queue_exhausted", "backend=%s reason=transient_retry_budget_exhausted err=%v", backend, err)
	r.surfaceFatal("dispatch_queue_exhausted", backend, msg)
	r.endTaskWithCode(1, msg, "dispatch_queue_exhausted")
	return stepResult{action: stepFatal, code: 1, fatal: msg}
}

// handleTransientSpawnFailure is the single failover path for backend-local
// transient failures (503 busy, 5xx/429, connection resets): short breaker on
// the failing backend, immediate switch when another candidate remains, and
// backoff+retry when the candidate is the only/last one. Never immediately
// fatal or cancelled.
// spawnBudgetCause reports whether this spawn can no longer make progress:
// either the caller canceled the shared run context or the candidate's
// cold-start ready budget expired. A step-local timeout (for example a 15s
// MCP or 30s sync context) does NOT match here; it remains a normal
// transient step failure and may fail over to the next candidate.
func (r *acpRunner) spawnBudgetCause() error {
	if r == nil {
		return nil
	}
	if r.ctx != nil && r.ctx.Err() != nil {
		return r.ctx.Err()
	}
	if r.cold != nil && r.cold.timedOut() {
		return errors.New(r.cold.timeoutMessage())
	}
	return nil
}

func (r *acpRunner) spawnBudgetExhausted() bool {
	return r.spawnBudgetCause() != nil
}

// spawnBudgetExhaustedResult records budget exhaustion as a retryable queue
// outcome (not a false artifact/credential/MCP fatal), never burns a spawn
// breaker, and terminates without selecting another candidate. When coldstart
// expired, teardown already sent the explicit JSON-RPC error frames and the
// task record keeps the established coldstart_timeout classification.
func (r *acpRunner) spawnBudgetExhaustedResult(stage, backend, step string, cause error, taskCode string) stepResult {
	if cause == nil {
		cause = context.Canceled
	}
	if stage == "" {
		stage = "spawn"
	}
	if taskCode == "" {
		taskCode = "spawn_budget_exhausted"
	}
	msg := fmt.Sprintf("spawn time budget exhausted: %v (backend=%s step=%s trace=%s)",
		cause, backend, step, r.cfg.trace)
	coldExpired := r.cold != nil && r.cold.timedOut()
	if coldExpired {
		msg = r.cold.timeoutMessage()
		taskCode = "coldstart_timeout"
	}
	r.decisionf(stage, "queue", "spawn_budget_exhausted",
		"backend=%s step=%s reason=spawn_budget_exhausted err=%v", backend, step, cause)
	r.revokeDispatchCred("spawn-budget-exhausted", true)
	r.inflight.releaseAll()
	if !coldExpired {
		r.surfaceFatalRecoverable("spawn_budget_exhausted", backend, msg, true)
	}
	r.endAttempt(1, msg, taskCode)
	if coldExpired {
		r.logf("DISPATCH-COLDSTART-TERMINAL trace=%s backend=%s", r.cfg.trace, backend)
	}
	return stepResult{action: stepFatal, code: 1, fatal: msg}
}

// expandTransientTargets reselects healthy alternatives from the full
// candidate pool for a transient failure on the last candidate. Seen
// backends and breaker-open (spawn or artifact) alternatives are dropped
// so expansion never re-selects a poison candidate.
func (r *acpRunner) expandTransientTargets(target preflight.Target) []preflight.Target {
	tried := r.spawnTargets
	if len(tried) == 0 {
		tried = []preflight.Target{target}
	}
	expand := r.transientExpandFn
	if expand == nil {
		expand = r.resolveSpawnAlternatives
	}
	seen := make(map[string]bool, len(tried))
	for _, t := range tried {
		seen[t.Backend.Name] = true
	}
	now := time.Now()
	var out []preflight.Target
	for _, alt := range expand(tried) {
		name := alt.Backend.Name
		if seen[name] {
			continue
		}
		if _, open := spawnBreakerOpen(name, now); open {
			continue
		}
		if _, open := artifactBreakerOpen(name, now); open {
			continue
		}
		seen[name] = true
		r.logf("TRANSIENT-EXPAND trace=%s from=%s to=%s", r.spawnTrace(), target.Backend.Name, name)
		out = append(out, alt)
	}
	return out
}

func (r *acpRunner) handleTransientSpawnFailure(target preflight.Target, err error, errCode, stage string, i, ntargets int, spec stepSpec) stepResult {
	backend := target.Backend.Name
	if cause := r.spawnBudgetCause(); cause != nil {
		return r.spawnBudgetExhaustedResult(stage, backend, spec.nextLabel, cause, "spawn_budget_exhausted")
	}
	entry, merr := markSpawnBreaker(target, errCode, err)
	failures := 1
	if merr != nil {
		r.logf("SPAWN-BREAKER-ERROR trace=%s backend=%s err=%v", r.spawnTrace(), backend, merr)
	} else {
		failures = entry.Failures
		r.logf("SPAWN-BREAKER-OPEN trace=%s backend=%s until=%s ttl_s=%d failures=%d reason=%v",
			r.spawnTrace(), backend, time.Unix(entry.UntilUnix, 0).UTC().Format(time.RFC3339),
			entry.TTLSeconds, entry.Failures, err)
	}
	wait := spawnRetryBackoff(failures)
	if spec.stage == "sync" {
		// 同步失败一次就是一次整包重压，用更长的指数退避 + 抖动，
		// 避免多路 lane 在同一秒一起重试（BRIDGE-PUSH-FD-LEAK-20261223）。
		wait = syncRetryBackoff(failures)
	}
	hasNext := i < ntargets-1
	if !hasNext {
		// G3 transient 扩池: deterministic/artifact failures reselect from
		// the full pool when the list is exhausted; transient failures
		// only backed off on the same last candidate, burning the retry
		// budget while a healthy alternative sat outside the initial
		// list. Expand once per failure; breaker-open/seen alternatives
		// are filtered, and no alternative keeps backoff+retry.
		if alts := r.expandTransientTargets(target); len(alts) > 0 {
			r.pendingTransientAlts = alts
			r.decisionf(stage, "next", errCode, "backend=%s step=%s reason=transient_expand failures=%d alts=%d err=%v",
				backend, spec.nextLabel, failures, len(alts), err)
			r.endAttempt(1, err.Error(), errCode)
			r.inflight.releaseAll()
			return stepResult{action: stepNext}
		}
	}
	if hasNext {
		r.decisionf(stage, "next", errCode, "backend=%s step=%s reason=transient_failover failures=%d err=%v",
			backend, spec.nextLabel, failures, err)
		r.endAttempt(1, err.Error(), errCode)
		if r.f != nil && r.f.verbose {
			fmt.Fprintf(os.Stderr, "[acp-remote] %s %s：%v；瞬时失败，熔断 %s 并换下一个远端 (trace=%s)\n",
				backend, spec.nextLabel, err, backend, r.spawnTrace())
		}
		r.inflight.releaseAll()
		return stepResult{action: stepNext}
	}
	r.decisionf(stage, "queue", errCode, "backend=%s step=%s reason=transient_backoff failures=%d wait=%s err=%v",
		backend, spec.nextLabel, failures, wait, err)
	r.endAttempt(1, err.Error(), errCode)
	if r.f != nil && r.f.verbose {
		fmt.Fprintf(os.Stderr, "[acp-remote] %s %s：%v；瞬时失败，退避 %s 后重试同一候选 (trace=%s)\n",
			backend, spec.nextLabel, err, wait, r.spawnTrace())
	}
	r.inflight.releaseAll()
	if !r.waitSpawnBackoff(wait, stage, errCode, backend, err) {
		if cause := r.spawnBudgetCause(); cause != nil {
			return r.spawnBudgetExhaustedResult(stage, backend, spec.nextLabel, cause, "spawn_budget_exhausted")
		}
		// Deferred mode hands control back to the queue budget instead of
		// surfacing a terminal frame from here.
		if r.deferHandshakeOn() {
			return stepResult{action: stepNext}
		}
		return r.transientRetryExhausted(stage, errCode, backend, err)
	}
	return stepResult{action: stepRetry}
}

// isTransientSpawnError classifies backend-local/transient spawn failures
// (503 busy, 5xx/429, connection/timeout resets) that must fail over or
// backoff+retry instead of becoming a fatal session cancellation.
// Deterministic global config/credential errors do not match and keep their
// explicit fail-closed terminal handling.
func isTransientSpawnError(err error) bool {
	if err == nil {
		return false
	}
	var he *client.HTTPStatusError
	if errors.As(err, &he) {
		switch he.Code {
		case http.StatusRequestTimeout, http.StatusTooManyRequests,
			http.StatusInternalServerError, http.StatusBadGateway,
			http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			return true
		}
	}
	msg := strings.ToLower(err.Error())
	for _, needle := range []string{
		"service unavailable",
		"http 502",
		"http 503",
		"http 504",
		"http 500",
		"too many requests",
		"temporarily unavailable",
		"temporary failure",
		"try again later",
		"busy",
		"connection reset",
		"broken pipe",
		"i/o timeout",
		"deadline exceeded",
		"unexpected eof",
		"no route to host",
		"network is unreachable",
	} {
		if strings.Contains(msg, needle) {
			return true
		}
	}
	return false
}

// poisonCandidateSkip reports whether the runTargets loop must skip
// targets[i] because a short breaker (spawn or artifact) is open for it and
// a later candidate exists to switch to. The pre-loop filters only run
// once; without this in-loop recheck, stepNext can land on a candidate
// whose breaker opened earlier in the same run, and a stepRetry restart
// (i=-1) re-selects the poison candidate that just failed fatal/no-progress
// instead of switching. The last remaining candidate is never skipped:
// existing backoff/retry owns the all-poison case, never a bare terminal.
func poisonCandidateSkip(targets []preflight.Target, i int, now time.Time) (bool, string) {
	if i < 0 || i >= len(targets)-1 {
		return false, ""
	}
	name := targets[i].Backend.Name
	if e, open := spawnBreakerOpen(name, now); open {
		return true, fmt.Sprintf("spawn_breaker_open backend=%s until=%s failures=%d code=%s reason=%s",
			name, time.Unix(e.UntilUnix, 0).UTC().Format(time.RFC3339), e.Failures, e.Code, e.Reason)
	}
	if e, open := artifactBreakerOpen(name, now); open {
		return true, fmt.Sprintf("artifact_breaker_open backend=%s until=%s failures=%d reason=%s",
			name, time.Unix(e.UntilUnix, 0).UTC().Format(time.RFC3339), e.Failures, e.Reason)
	}
	return false, ""
}

// sessionTerminalBreakerCode classifies session-stage terminal outcomes that
// prove the candidate is poison: it produced no progress at all. Exit
// non-zero WITH output (Fallback=false) is a task failure, not backend
// poison, and must not burn the breaker; migratable transport death is
// charged by migration health, not here; cred rejection has its own path.
func sessionTerminalBreakerCode(res sessionclient.Result, coldTimedOut, initSeen bool) string {
	if res.Migratable || res.ErrorCode == "cred_spawn_rejected" {
		return ""
	}
	if coldTimedOut && !initSeen {
		return "coldstart_no_progress"
	}
	if res.Exited {
		if res.Code != 0 && res.Fallback {
			return "session_exit_no_progress"
		}
		return ""
	}
	if res.NeverConnected || res.Fallback {
		return "session_no_progress"
	}
	return ""
}

// markSessionTerminalBreaker opens the short spawn breaker for a no-progress
// session terminal so the next spawn (and poisonCandidateSkip in this run)
// switches candidate instead of re-selecting the poison backend. Returns
// whether a breaker was marked.
func markSessionTerminalBreaker(target preflight.Target, res sessionclient.Result, coldTimedOut, initSeen bool) bool {
	code := sessionTerminalBreakerCode(res, coldTimedOut, initSeen)
	if code == "" {
		return false
	}
	reason := res.Reason
	if reason == "" {
		reason = code
	}
	_, err := markSpawnBreaker(target, code, errors.New(reason))
	return err == nil
}
