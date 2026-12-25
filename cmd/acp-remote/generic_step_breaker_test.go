package main

// G1 generic-step breaker (2026-12-25): config/cred/capability/env steps
// previously had no breaker and no pool expansion on deterministic failure:
// a single candidate went straight fatal, and a poison candidate was never
// breaker-filtered on re-selection. Global errors (bad manifest/config,
// broker policy) must stay named fatal without burning the pool; local
// errors (lease permission/disk/stale executor) open the short spawn
// breaker, expand the pool, and backoff instead of terminal.

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/tasklog"
)

func genericRunner() *acpRunner {
	return &acpRunner{
		ctx:        context.Background(),
		f:          &acpFlags{},
		cfg:        &acpConfig{trace: "g1-test"},
		inflight:   newInflightHold(nil),
		appendTask: func(tasklog.Record) {},
		errTail:    tasklog.NewTail(4096),
		logf:       func(string, ...any) {},
	}
}

func TestClassifyGenericStepFailureGlobalLocal(t *testing.T) {
	cases := []struct {
		code string
		msg  string
		want genericStepScope
	}{
		{"agent_config_invalid", "agent config manifest invalid: unknown field", genericScopeGlobal},
		{"agent_config_invalid", "清单中没有工件 pi", genericScopeGlobal},
		{"capability_unavailable", "repo-not-allowed: stickland1101/other", genericScopeGlobal},
		{"pi_cred_ref_failed", "cred ref unresolved: provider key missing in config", genericScopeGlobal},
		{"agent_config_invalid", "write config: permission denied", genericScopeLocal},
		{"env_upload_failed", "upload env file: no space left on device", genericScopeLocal},
		{"cred_refresh_failed", "version_stale_no_updater on lease", genericScopeLocal},
		{"capability_unavailable", "lease token stale for this executor", genericScopeLocal},
		{"env_upload_failed", "something odd happened", genericScopeUnknown},
	}
	for _, tc := range cases {
		got := classifyGenericStepFailure(tc.code, errors.New(tc.msg))
		if got != tc.want {
			t.Errorf("%s %q: scope=%v want %v", tc.code, tc.msg, got, tc.want)
		}
	}
}

func TestGenericLocalFailureBreakerBackoffNotFatal(t *testing.T) {
	isolateOASpawnTest(t)
	r := genericRunner()
	a := stepTarget("g1-a")
	targets, s := r.handleGenericStepFailure(a,
		errors.New("write config: permission denied"),
		"agent_config_invalid", []preflight.Target{a}, 0, configStep)
	if s.action == stepFatal {
		t.Fatalf("single local generic failure must backoff/retry, got fatal %q", s.fatal)
	}
	if s.action != stepRetry {
		t.Fatalf("action=%v want stepRetry", s.action)
	}
	if len(targets) != 1 {
		t.Fatalf("targets=%d want 1 (no pool to expand)", len(targets))
	}
	e, open := spawnBreakerOpen("g1-a", time.Now())
	if !open || e.Code != "agent_config_invalid" {
		t.Fatalf("spawn breaker must open with generic code, open=%v entry=%+v", open, e)
	}
	if !deterministicSpawnBreakerCode("agent_config_invalid") {
		t.Fatal("generic code must be deterministic-breaker filtered on re-selection")
	}
	// Poison re-selection: with a later candidate, g1-a is skipped.
	b := stepTarget("g1-b")
	if skip, _ := poisonCandidateSkip([]preflight.Target{a, b}, 0, time.Now()); !skip {
		t.Fatal("breaker-open generic poison candidate must be skipped")
	}
}

func TestGenericLocalFailureSwitchesCandidate(t *testing.T) {
	isolateOASpawnTest(t)
	r := genericRunner()
	a, b := stepTarget("g1-a"), stepTarget("g1-b")
	_, s := r.handleGenericStepFailure(a,
		errors.New("upload env file: read-only file system"),
		"env_upload_failed", []preflight.Target{a, b}, 0, argvStep)
	if s.action != stepNext {
		t.Fatalf("local generic failure with next candidate: action=%v want stepNext", s.action)
	}
	if _, open := spawnBreakerOpen("g1-a", time.Now()); !open {
		t.Fatal("breaker must open for failing candidate")
	}
	if _, open := spawnBreakerOpen("g1-b", time.Now()); open {
		t.Fatal("healthy candidate must not be breaker-burned")
	}
}

func TestGenericGlobalFailureFatalNoBreaker(t *testing.T) {
	isolateOASpawnTest(t)
	r := genericRunner()
	a, b := stepTarget("g1-a"), stepTarget("g1-b")
	// Even with a next candidate, a global config error is named fatal:
	// probing every backend cannot fix a bad manifest, and no breaker burns.
	_, s := r.handleGenericStepFailure(a,
		errors.New("agent config manifest invalid: unknown field"),
		"agent_config_invalid", []preflight.Target{a, b}, 0, configStep)
	if s.action != stepFatal {
		t.Fatalf("global generic failure: action=%v want stepFatal", s.action)
	}
	for _, name := range []string{"g1-a", "g1-b"} {
		if _, open := spawnBreakerOpen(name, time.Now()); open {
			t.Fatalf("global failure must not open breaker for %s", name)
		}
	}
}
