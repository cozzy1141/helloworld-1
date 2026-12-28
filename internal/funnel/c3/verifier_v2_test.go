package c3

import (
	"strings"
	"testing"
)

func hasReason(v Verdict, sub string) bool {
	for _, r := range v.Reasons {
		if strings.Contains(r, sub) {
			return true
		}
	}
	return false
}

// A1: full-length sha tag normalizes (shard1 wins).
func TestV2FullShaTagNormalizes(t *testing.T) {
	if NormalizeTag(sha) != "89eade4" || NormalizeTag("sha-"+sha) != "89eade4" {
		t.Fatal("full sha / sha-full must normalize to sha7")
	}
	in := good()
	in.ImageTag = sha
	if v := Verify(in); v.State != Deliverable {
		t.Fatalf("full sha tag: %v", v)
	}
}

// A2: digest aligned wins over wrong/bad/latest tag; unaligned keeps blocked.
func TestV2DigestPinWinsOverTag(t *testing.T) {
	for _, tag := range []string{"deadbee", "latest", "89eade47", ""} {
		in := good()
		in.ImageTag = tag
		v := Verify(in)
		if v.State != Deliverable || !hasReason(v, "tag_hint_ignored_digest_pin") {
			t.Fatalf("tag %q digest aligned: want deliverable+hint reason, got %v", tag, v)
		}
	}
	in := good()
	in.DeployedDigest = ""
	in.ImageTag = "deadbee"
	if v := Verify(in); v.State != Blocked {
		t.Fatalf("tag mismatch without digest identity must stay blocked: %v", v)
	}
	// Reverse: tag match never rescues digest mismatch.
	in = good()
	in.DeployedDigest = "sha256:ba1765c100000000000000000000000000000000000000000000000000000000"
	if v := Verify(in); v.State != Blocked {
		t.Fatalf("digest mismatch must stay blocked: %v", v)
	}
}

// A3: WARN bars deliverable, never masks blocked.
func TestV2WarnPriority(t *testing.T) {
	in := good()
	in.Warnings = []string{"smoke_partial"}
	if v := Verify(in); v.State != Unverified || !hasReason(v, "warn_present:smoke_partial") {
		t.Fatalf("warn must downgrade to unverified: %v", v)
	}
	in.RunConclusion = "failure"
	if v := Verify(in); v.State != Blocked || !hasReason(v, "warn_present") {
		t.Fatalf("blocked must outrank warn: %v", v)
	}
}

// B2: dual-spelling probes.
func TestV2DualSpellingProbes(t *testing.T) {
	in := good()
	in.ManifestStatus = 0
	in.ManifestProbes = map[string]int{"89eade4": 200, "sha-89eade4": 404}
	if v := Verify(in); v.State != Deliverable {
		t.Fatalf("any canonical 200 wins: %v", v)
	}
	in.ManifestProbes = map[string]int{"89eade4": 404, "sha-89eade4": 404}
	if v := Verify(in); v.State != Blocked {
		t.Fatalf("both spellings 404 must block: %v", v)
	}
	for name, probes := range map[string]map[string]int{
		"single 404":   {"sha-89eade4": 404},
		"noncanonical": {"89eade47": 404},
		"probe 429":    {"89eade4": 429},
		"probe 503":    {"89eade4": 503, "sha-89eade4": 404},
		"probe 401":    {"89eade4": 401},
	} {
		in.ManifestProbes = probes
		if v := Verify(in); v.State != Unverified {
			t.Fatalf("%s: want unverified got %v", name, v)
		}
	}
	// Legacy single-value 404: spelling unknown, no false blocked.
	in = good()
	in.ManifestStatus = 404
	if v := Verify(in); v.State != Unverified {
		t.Fatalf("legacy 404 spelling unknown must be unverified: %v", v)
	}
	in.ManifestStatus = 429
	if v := Verify(in); v.State != Unverified {
		t.Fatalf("legacy 429 probe error must be unverified: %v", v)
	}
}

// B4-1: gate-shaped verdicts.
func TestV2VerifyGate1(t *testing.T) {
	g := GateInput{Kind: "trunk_gate_run", ChainState: "ok", CandidateState: "all_green",
		KickedCount: 1, KickedKnown: true, BaseSHA: sha, CurrentBaseSHA: sha, FulltreeVerify: "pass"}
	if v := VerifyGate(g); v.State != Deliverable {
		t.Fatalf("gate1 pass row: %v", v)
	}
	g.FulltreeVerify = "fail"
	if v := VerifyGate(g); v.State != Unverified {
		t.Fatalf("fulltree fail is unverified not blocked: %v", v)
	}
	g.FulltreeVerify = "pass"
	g.CurrentBaseSHA = strings.Repeat("b", 40)
	if v := VerifyGate(g); v.State != Blocked {
		t.Fatalf("base stale blocked: %v", v)
	}
	g.CurrentBaseSHA = "7c5e1b45" // short sha readback: not stale, unverified
	if v := VerifyGate(g); v.State != Unverified {
		t.Fatalf("short current base must be unverified: %v", v)
	}
	g.CurrentBaseSHA = sha
	g.KickedCount = 0
	if v := VerifyGate(g); v.State != Unverified {
		t.Fatalf("no red kicked unverified: %v", v)
	}
	g.ChainState = "broken"
	if v := VerifyGate(g); v.State != Blocked {
		t.Fatalf("chain broken blocked: %v", v)
	}
}

func TestV2VerifyGate5And8(t *testing.T) {
	tr, fa := true, false
	one, two, three := 1, 2, 3
	g5 := GateInput{Kind: "trunk_gate_sla",
		EnforceEnv: map[string]*bool{CanonicalEnforceEnv: &tr},
		SLADeleted: &one, SLARejected: &two, SLASkipped: &three}
	if v := VerifyGate(g5); v.State != Deliverable {
		t.Fatalf("gate5: %v", v)
	}
	g5.SLASkipped = nil
	if v := VerifyGate(g5); v.State != Unverified {
		t.Fatalf("gate5 null count unverified (never fill 0): %v", v)
	}
	g5.SLASkipped = &three
	g5.EnforceEnv[CanonicalEnforceEnv] = &fa
	if v := VerifyGate(g5); v.State != Blocked {
		t.Fatalf("gate5 enforce false blocked: %v", v)
	}
	g5.EnforceEnv = map[string]*bool{CanonicalEnforceEnv: &tr, "branch_delete_enabled": &fa}
	if v := VerifyGate(g5); v.State != Blocked || !hasReason(v, "enforce_env_conflict") {
		t.Fatalf("gate5 env conflict blocked: %v", v)
	}
	scan := true
	g8 := GateInput{Kind: "trunk_gate_schema", CleanLanded: 1, CollisionRejected: 1, ScanComplete: &scan}
	if v := VerifyGate(g8); v.State != Deliverable {
		t.Fatalf("gate8: %v", v)
	}
	g8.CollisionRejected = 0
	if v := VerifyGate(g8); v.State != Unverified {
		t.Fatalf("gate8 missing collision sample unverified: %v", v)
	}
	g8.BehaviorError = true
	if v := VerifyGate(g8); v.State != Blocked {
		t.Fatalf("gate8 behavior error blocked: %v", v)
	}
	if v := VerifyGate(GateInput{Kind: "nope"}); v.State != Unverified {
		t.Fatalf("unknown gate kind unverified: %v", v)
	}
}
