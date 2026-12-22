package credbroker

import (
	"strings"
	"testing"
)

func TestRestrictedRefAllowHits(t *testing.T) {
	cases := []struct {
		pattern string
		want    []string
	}{
		{"refs/heads/investigate/*", []string{"refs/heads/investigate/"}},
		{"refs/heads/investigate/lane-1", []string{"refs/heads/investigate/"}},
		{"refs/heads/report/2026-12-22/x", []string{"refs/heads/report/"}},
		{"refs/heads/inv*/x", []string{"refs/heads/investigate/"}},
		{"refs/heads/*/x", []string{"refs/heads/investigate/", "refs/heads/report/", "refs/heads/audit/", "refs/heads/probe/"}},
		{"refs/heads/invest", nil},
		{"refs/heads/report/*", []string{"refs/heads/report/"}},
		{"refs/heads/audit/*", []string{"refs/heads/audit/"}},
		{"refs/heads/probe/*", []string{"refs/heads/probe/"}},
		{"refs/heads/*", restrictedRefAllowNamespaces},
		{"refs/heads/fix/*", nil},
		{"refs/heads/feat/*", nil},
		{"refs/heads/beta", nil},
	}
	for _, tc := range cases {
		got := RestrictedRefAllowHits(Grant{Entry: "git/test", RefAllow: []string{tc.pattern}})
		if len(got) != len(tc.want) {
			t.Errorf("%s: hits = %v, want %v", tc.pattern, got, tc.want)
			continue
		}
		for i := range got {
			if got[i] != tc.want[i] {
				t.Errorf("%s: hits = %v, want %v", tc.pattern, got, tc.want)
			}
		}
	}
}

func TestApplyRestrictedRefAllowModes(t *testing.T) {
	g := Grant{Entry: "git/test", Ops: []string{OpPush}, RefAllow: []string{"refs/heads/investigate/*"}}
	for _, mode := range []RefRestrictMode{RefRestrictShadow, RefRestrictOff, ""} {
		if err := ApplyRestrictedRefAllow(g, mode); err != nil {
			t.Fatalf("mode %q must not block: %v", mode, err)
		}
	}
	err := ApplyRestrictedRefAllow(g, RefRestrictEnforce)
	if err == nil || !strings.Contains(err.Error(), "retired namespace") {
		t.Fatalf("enforce = %v", err)
	}
	if err := ApplyRestrictedRefAllow(Grant{Entry: "git/test", RefAllow: []string{"refs/heads/fix/*"}}, RefRestrictEnforce); err != nil {
		t.Fatalf("fix/* must stay allowed: %v", err)
	}
}

// TestValidateGrantRestrictedRefAllowMode proves the switch is wired into the
// real issuance validator: shadow leaves the pre-existing lane-ceiling denial,
// enforce reports the retired namespace first.
func TestValidateGrantRestrictedRefAllowMode(t *testing.T) {
	g := Grant{Entry: "git/test", Ops: []string{OpPush}, RefAllow: []string{"refs/heads/investigate/*"}}
	t.Setenv("BRIDGE_REF_ALLOW_RESTRICTED", "shadow")
	if err := validateGrant(KindGit, g); err == nil || strings.Contains(err.Error(), "retired namespace") {
		t.Fatalf("shadow validateGrant = %v", err)
	}
	t.Setenv("BRIDGE_REF_ALLOW_RESTRICTED", "enforce")
	if err := validateGrant(KindGit, g); err == nil || !strings.Contains(err.Error(), "retired namespace") {
		t.Fatalf("enforce validateGrant = %v", err)
	}
}
