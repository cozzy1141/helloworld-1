package main

import (
	"errors"
	"testing"
)

func TestClassifyMigrationFailureSingleSource(t *testing.T) {
	cases := []struct {
		name      string
		reason    string
		code      string
		transient bool
		retryable bool
	}{
		{"probe transient", "connection reset by peer", credRepoProbeClassTransient, true, false},
		{"probe missing", "repo not found", credRepoProbeClassMissing, false, false},
		{"probe denied", "permission denied", credRepoProbeClassDenied, false, false},
		{"probe invalid", "bad request", credRepoProbeClassInvalid, false, false},
		{"invalid params", "invalid params: bad cwd", "", false, false},
		{"unknown session permanent", "unknown sessionId sid-1", "", false, false},
		{"auth_required terminal", "auth_required", "auth_required", false, false},
		{"transport timeout retryable", "等待响应超时", "", true, true},
		{"transport eof retryable", "unexpected eof", "", true, true},
		{"no alt transient not retryable", "no_alternative_lease: colab-f", "no_alternative_lease", true, false},
		{"cooldown transient", "migration_cooldown: 冷却等不起", "migration_exhausted", true, false},
		{"default exhaustion transient", "budget exhausted", "migration_exhausted", true, false},
		{"off switch permanent", "migration_off", "", false, false},
	}
	for _, tc := range cases {
		info := classifyMigrationFailure(tc.reason, tc.code)
		if got := info.Class == migrationFailureTransient; got != tc.transient {
			t.Errorf("%s: transient=%v want %v (%+v)", tc.name, got, tc.transient, info)
		}
		if info.Retryable != tc.retryable {
			t.Errorf("%s: retryable=%v want %v (%+v)", tc.name, info.Retryable, tc.retryable, info)
		}
		if got := isTransientMigrationFailure(tc.reason, tc.code); got != tc.transient {
			t.Errorf("%s: isTransient=%v want %v", tc.name, got, tc.transient)
		}
	}

	// Existing wrappers must consume the same classification.
	if !reasonRetryable("i/o timeout") || reasonRetryable("invalid params") {
		t.Fatal("reasonRetryable 未走统一分类")
	}
	if loadFailureRetryable(errors.New("connection reset by peer")) != true ||
		loadFailureRetryable(errors.New("invalid params: nope")) != false {
		t.Fatal("loadFailureRetryable 未走统一分类")
	}
	transientProbe := &credRepoProbeFailure{Detail: "try later", FailureClass: credRepoProbeClassTransient}
	permanentProbe := &credRepoProbeFailure{Detail: "i/o timeout", FailureClass: credRepoProbeClassInvalid}
	if !transientProbe.transient() || permanentProbe.transient() {
		t.Fatal("credRepoProbeFailure.transient 未走统一分类")
	}
	if (&credRepoProbeFailure{}).transient() {
		t.Fatal("empty probe failure must be permanent")
	}
}
