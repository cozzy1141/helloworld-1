package lanelledger

import "testing"

func TestFakeWireAgentsResolve(t *testing.T) {
	zero := 0
	if a := ResolveSpawnGuardAgents(&zero); a == nil || *a != 0 {
		t.Fatalf("option wins: %v", a)
	}
	t.Setenv("BRIDGE_SPAWN_GUARD_AGENTS", "3")
	if a := ResolveSpawnGuardAgents(nil); a == nil || *a != 3 {
		t.Fatalf("env: %v", a)
	}
	t.Setenv("BRIDGE_SPAWN_GUARD_AGENTS", "bogus")
	if a := ResolveSpawnGuardAgents(nil); a != nil {
		t.Fatalf("invalid env must be unknown nil, got %v", *a)
	}
	t.Setenv("BRIDGE_SPAWN_GUARD_AGENTS", "")
	if a := ResolveSpawnGuardAgents(nil); a != nil {
		t.Fatalf("unset env unknown nil, got %v", *a)
	}
}

func TestFakeWireDowngradeBeforeWrite(t *testing.T) {
	zero, one := 0, 1
	rate := 0.0
	pass := SpawnGuard{Known: true, Verdict: "PASS", CancelledRate: &rate}
	if g := ApplyFakeTrueRowGuard(pass, ResolveSpawnGuardAgents(&zero)); g.Verdict != "FAIL" {
		t.Fatalf("agents=0 PASS must downgrade FAIL pre-write, got %s", g.Verdict)
	}
	if g := ApplyFakeTrueRowGuard(pass, ResolveSpawnGuardAgents(&one)); g.Verdict != "PASS" {
		t.Fatalf("agents>0 PASS stays, got %s", g.Verdict)
	}
	if g := ApplyFakeTrueRowGuard(pass, nil); g.Verdict != "UNKNOWN" {
		t.Fatalf("agents unknown PASS downgrades UNKNOWN, got %s", g.Verdict)
	}
}
