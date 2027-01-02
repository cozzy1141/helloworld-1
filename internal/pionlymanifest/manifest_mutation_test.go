package pionlymanifest

import "testing"

func TestJudgeMutationMatrix(t *testing.T) {
	cases := []struct {
		name string
		m    map[string]Entry
		key  string
		sha  string
		want string
	}{
		{"enabled-matching-sha", map[string]Entry{"pi": {Enabled: true, SHA256: "aa"}}, "pi", "aa", "pi_only_distributor=ok"},
		{"enabled-mismatch-sha", map[string]Entry{"pi": {Enabled: true, SHA256: "aa"}}, "pi", "bb", "pi_only_distributor=reject_sha256"},
		{"enabled-empty-sha-entry-any", map[string]Entry{"pi": {Enabled: true}}, "pi", "anything", "pi_only_distributor=ok"},
		{"enabled-empty-sha-entry-empty", map[string]Entry{"pi": {Enabled: true}}, "pi", "", "pi_only_distributor=ok"},
		{"disabled-registered-matching", map[string]Entry{"claude": {Enabled: false, SHA256: "cc"}}, "claude", "cc", "pi_only_distributor=ok"},
		{"disabled-registered-empty-given", map[string]Entry{"claude": {Enabled: false, SHA256: "cc"}}, "claude", "", "pi_only_distributor=reject_sha256"},
		{"disabled-registered-mismatch", map[string]Entry{"claude": {Enabled: false, SHA256: "cc"}}, "claude", "dd", "pi_only_distributor=reject_sha256"},
		{"disabled-unregistered-with-sha", map[string]Entry{"claude": {Enabled: false}}, "claude", "cc", "pi_only_distributor=reject_sha256"},
		{"disabled-unregistered-empty", map[string]Entry{"claude": {Enabled: false}}, "claude", "", "pi_only_distributor=reject_sha256"},
		{"unknown-with-sha", map[string]Entry{}, "nope", "aa", "pi_only_distributor=reject_unknown"},
		{"nil-manifest", nil, "pi", "", "pi_only_distributor=reject_unknown"},
	}
	for _, c := range cases {
		if got := Judge(c.m, c.key, c.sha); got != c.want {
			t.Errorf("%s: got %s want %s", c.name, got, c.want)
		}
	}
}

func TestPrunableMatrix(t *testing.T) {
	for name, want := range map[string]bool{"pi": false, "loader": false, "claude": true, "opencode": true, "": true, "unknown": true} {
		if got := Prunable(name); got != want {
			t.Errorf("Prunable(%q)=%v want %v", name, got, want)
		}
	}
}

func TestDefaultExact(t *testing.T) {
	d := Default()
	if len(d) != 3 {
		t.Fatalf("len=%d", len(d))
	}
	for _, k := range []string{"pi", "claude", "opencode"} {
		if d[k].SHA256 != "" {
			t.Fatalf("%s sha preset %q", k, d[k].SHA256)
		}
	}
}
