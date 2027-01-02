package pionlymanifest

import "testing"

func TestJudgeDefaultsPiOnly(t *testing.T) {
	d := Default()
	if !d["pi"].Enabled || d["claude"].Enabled || d["opencode"].Enabled {
		t.Fatalf("defaults not pi-only: %+v", d)
	}
	if got := Judge(d, "pi", d["pi"].SHA256); got != "pi_only_distributor=ok" {
		t.Fatalf("got %s", got)
	}
}
func TestJudgeShaMismatchFailClosed(t *testing.T) {
	if got := Judge(Default(), "claude", "deadbeef"); got != "pi_only_distributor=reject_sha256" {
		t.Fatalf("got %s", got)
	}
	if got := Judge(Default(), "unknown", ""); got != "pi_only_distributor=reject_unknown" {
		t.Fatalf("got %s", got)
	}
}
func TestKeep2Whitelist(t *testing.T) {
	if Prunable("pi") || Prunable("loader") || !Prunable("claude") {
		t.Fatal("keep-2 whitelist broken")
	}
}
