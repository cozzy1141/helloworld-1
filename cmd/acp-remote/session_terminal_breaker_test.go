package main

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/sessionclient"
)

func TestSessionTerminalBreakerCode(t *testing.T) {
	cases := []struct {
		name string
		res  sessionclient.Result
		cold bool
		init bool
		want string
	}{
		{"exit-nonzero-no-output", sessionclient.Result{Exited: true, Code: 1, Fallback: true, Reason: "boom"}, false, false, "session_exit_no_progress"},
		{"never-connected", sessionclient.Result{Code: 255, NeverConnected: true, Fallback: true, Reason: "dial"}, false, false, "session_no_progress"},
		{"coldstart-no-init", sessionclient.Result{Code: 255, Reason: "cold"}, true, false, "coldstart_no_progress"},
		{"exit-nonzero-with-output", sessionclient.Result{Exited: true, Code: 1, Fallback: false, Reason: "task failed"}, false, true, ""},
		{"exit-zero", sessionclient.Result{Exited: true, Code: 0, Fallback: true}, false, true, ""},
		{"migratable", sessionclient.Result{Code: 255, Migratable: true, Reason: "1006"}, false, true, ""},
		{"coldstart-init-seen", sessionclient.Result{Code: 255, Reason: "cold"}, true, true, ""},
	}
	for _, tc := range cases {
		if got := sessionTerminalBreakerCode(tc.res, tc.cold, tc.init); got != tc.want {
			t.Errorf("%s: got %q want %q", tc.name, got, tc.want)
		}
	}
}

func TestMarkSessionTerminalBreakerOpensPoisonSkip(t *testing.T) {
	home := t.TempDir()
	t.Setenv("BRIDGE_SPAWN_BREAKER", filepath.Join(home, "spawn-breaker.json"))
	t.Setenv("BRIDGE_ARTIFACT_BREAKER", filepath.Join(home, "artifact-breaker.json"))
	target := preflight.Target{}
	target.Backend.Name = "poison-a"
	res := sessionclient.Result{Exited: true, Code: 2, Fallback: true, Reason: "adapter died instantly"}
	if !markSessionTerminalBreaker(target, res, false, false) {
		t.Fatal("expected breaker marked")
	}
	e, open := spawnBreakerOpen("poison-a", time.Now())
	if !open || e.Code != "session_exit_no_progress" {
		t.Fatalf("breaker not open with code: %+v open=%v", e, open)
	}
	other := preflight.Target{}
	other.Backend.Name = "healthy-b"
	if skip, _ := poisonCandidateSkip([]preflight.Target{target, other}, 0, time.Now()); !skip {
		t.Fatal("poison candidate not skipped after session terminal")
	}
	// 有输出的 exit 非零是任务失败不是后端毒性：不记熔断。
	healthy := preflight.Target{}
	healthy.Backend.Name = "healthy-b"
	if markSessionTerminalBreaker(healthy, sessionclient.Result{Exited: true, Code: 1, Fallback: false, Reason: "tests failed"}, false, true) {
		t.Fatal("with-output exit must not mark breaker")
	}
	if _, open := spawnBreakerOpen("healthy-b", time.Now()); open {
		t.Fatal("healthy backend breaker must stay closed")
	}
}
