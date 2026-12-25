package lanelledger

import (
	"os"
	"strconv"
	"strings"
)

// Fake true-row intercept: with zero executor agents there is no spawn
// sample denominator, so a guard verdict of PASS or a cancelled rate of
// 0% cannot be a true row — it is fabricated. Honest UNKNOWN with nil
// rate stays UNKNOWN. Agents unknown (nil) cannot certify PASS either.

func JudgeFakeTrueRow(g SpawnGuard, agents *int) JudgeVerdict {
	claimsPass := g.Verdict == "PASS"
	claimsZeroRate := g.CancelledRate != nil && *g.CancelledRate == 0
	if claimsPass && !g.Known {
		return JudgeVerdict{Verdict: "FAIL", Reason: "fake true row: PASS without known denominator"}
	}
	if agents != nil && *agents <= 0 {
		if claimsPass || claimsZeroRate {
			return JudgeVerdict{Verdict: "FAIL", Reason: "fake true row: agents=0 no denominator but verdict/rate claims success"}
		}
		return JudgeVerdict{Verdict: "UNKNOWN", Reason: "agents=0 no denominator"}
	}
	if agents == nil && claimsPass {
		return JudgeVerdict{Verdict: "UNKNOWN", Reason: "agents unknown, PASS uncertified"}
	}
	if claimsPass {
		return JudgeVerdict{Verdict: "PASS", Reason: "agents>0 denominator present"}
	}
	if g.Verdict == "FAIL" {
		return JudgeVerdict{Verdict: "FAIL", Reason: "guard FAIL"}
	}
	return JudgeVerdict{Verdict: "UNKNOWN", Reason: "guard UNKNOWN"}
}

// ApplyFakeTrueRowGuard downgrades a fabricated PASS/0% to FAIL and an
// uncertified PASS to UNKNOWN; never upgrades.
func ApplyFakeTrueRowGuard(g SpawnGuard, agents *int) SpawnGuard {
	v := JudgeFakeTrueRow(g, agents)
	g.Reasons = append(g.Reasons, "faketrue: "+v.Verdict+" "+v.Reason)
	if v.Verdict == "FAIL" {
		g.Verdict = "FAIL"
	} else if v.Verdict == "UNKNOWN" && g.Verdict == "PASS" {
		g.Verdict = "UNKNOWN"
	}
	return g
}

// ResolveSpawnGuardAgents: explicit option > env BRIDGE_SPAWN_GUARD_AGENTS
// > nil (unknown, never guessed 0). Invalid env is unknown.
func ResolveSpawnGuardAgents(opt *int) *int {
	if opt != nil {
		return opt
	}
	raw := strings.TrimSpace(os.Getenv("BRIDGE_SPAWN_GUARD_AGENTS"))
	if raw == "" {
		return nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 0 {
		return nil
	}
	return &n
}
