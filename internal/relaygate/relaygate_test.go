package relaygate

import (
	"strings"
	"testing"
)

// Scenario table (frozen Then; change_kind=infra, required
// integration/acceptance/regression):
// Given complete Windows relay evidence, When Evaluate runs, Then G0-G6 all
// pass but enabling stays off without an explicit user authorization.
// Given any single gate evidence is missing/wrong, Then exactly that gate
// fails and AllPass is false. Given user authorization plus all gates pass,
// Then EnableAllowed is true, yet the validator itself never enables.

func goodEvidence() Evidence {
	return Evidence{
		ArtifactName:         "bridge-windows-amd64.exe",
		ArtifactSizeBytes:    12345678,
		ExpectedSHA256:       strings.Repeat("a", 64),
		ActualSHA256:         strings.Repeat("A", 64),
		ExpectedVersion:      "23946cb",
		ReportedVersion:      "23946cb",
		InstallDryRunOK:      true,
		InstallDryRunNoWrite: true,
		ServiceRegistered:    true,
		ServiceName:          "bridge-serve",
		HealthOK:             true,
		HealthStatus:         "ok",
		RollbackReady:        true,
		RollbackArtifact:     "bridge-windows-amd64.exe.bak",
	}
}

func TestEvaluateAllGatesPassEnableDefaultOff(t *testing.T) {
	r := Evaluate(goodEvidence())
	if len(r.Gates) != 7 {
		t.Fatalf("gates=%d want 7", len(r.Gates))
	}
	for i, g := range r.Gates {
		want := "G" + string(rune('0'+i))
		if g.ID != want || !g.Pass {
			t.Fatalf("gate %d = %+v want %s pass", i, g, want)
		}
	}
	if !r.AllPass {
		t.Fatal("AllPass=false want true")
	}
	if r.EnableAllowed || r.Enabled {
		t.Fatalf("enable must default off: %+v", r)
	}
}

func TestEvaluateEnableRequiresUserAuthorization(t *testing.T) {
	ev := goodEvidence()
	ev.UserAuthorizedEnable = true
	r := Evaluate(ev)
	if !r.EnableAllowed {
		t.Fatal("EnableAllowed=false want true with authorization + all gates")
	}
	if r.Enabled {
		t.Fatal("validator must never enable by itself")
	}
	ev.HealthOK = false
	if r := Evaluate(ev); r.EnableAllowed {
		t.Fatal("EnableAllowed=true despite failing gate")
	}
}

func TestEvaluateEachGateFailsIndependently(t *testing.T) {
	cases := []struct {
		gate   string
		mutate func(*Evidence)
	}{
		{"G0", func(e *Evidence) { e.ArtifactSizeBytes = 0 }},
		{"G0", func(e *Evidence) { e.ArtifactName = "bridge-windows-amd64" }},
		{"G1", func(e *Evidence) { e.ActualSHA256 = strings.Repeat("b", 64) }},
		{"G1", func(e *Evidence) { e.ExpectedSHA256 = "abc" }},
		{"G2", func(e *Evidence) { e.ReportedVersion = "deadbee" }},
		{"G2", func(e *Evidence) { e.ExpectedVersion = "" }},
		{"G3", func(e *Evidence) { e.InstallDryRunOK = false }},
		{"G3", func(e *Evidence) { e.InstallDryRunNoWrite = false }},
		{"G4", func(e *Evidence) { e.ServiceRegistered = false }},
		{"G4", func(e *Evidence) { e.ServiceName = " " }},
		{"G5", func(e *Evidence) { e.HealthOK = false }},
		{"G5", func(e *Evidence) { e.HealthStatus = "degraded" }},
		{"G6", func(e *Evidence) { e.RollbackReady = false }},
		{"G6", func(e *Evidence) { e.RollbackArtifact = "" }},
	}
	for _, tc := range cases {
		ev := goodEvidence()
		tc.mutate(&ev)
		r := Evaluate(ev)
		if r.AllPass || r.EnableAllowed {
			t.Fatalf("%s mutation: AllPass/EnableAllowed true: %+v", tc.gate, r)
		}
		for _, g := range r.Gates {
			if g.ID == tc.gate && g.Pass {
				t.Fatalf("%s should fail: %+v", tc.gate, g)
			}
			if g.ID != tc.gate && !g.Pass {
				t.Fatalf("%s mutation also failed %s: %+v", tc.gate, g.ID, g)
			}
		}
	}
}

func TestDecodeEvidenceStrict(t *testing.T) {
	ev, err := DecodeEvidence(strings.NewReader(
		`{"artifact_name":"bridge.exe","artifact_size_bytes":1}`))
	if err != nil || ev.ArtifactName != "bridge.exe" {
		t.Fatalf("decode: %+v err=%v", ev, err)
	}
	if _, err := DecodeEvidence(strings.NewReader(`{"bogus":1}`)); err == nil {
		t.Fatal("unknown field must be rejected")
	}
	if _, err := DecodeEvidence(strings.NewReader(`{} {}`)); err == nil {
		t.Fatal("trailing JSON must be rejected")
	}
}
