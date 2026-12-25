package lanelledger

import "strings"

// Cred env injection classification (spawn side, cross-check with cutover
// cred_spawn_rejected): presence-only, never values. Distinguishes
// injection never happened (all session cred keys absent), partial
// injection (some keys present — wiring bug, not supply), and spawn
// rejected on cred grounds despite injection. Nil presence map is
// UNKNOWN, never treated as all-absent.

var credEnvKeys = []string{
	"BRIDGE_CRED_TOKEN", "BRIDGE_CRED_ID", "BRIDGE_CRED_LANE",
	"BRIDGE_CRED_URL", "BRIDGE_CRED_LEASE",
}

type CredEnvVerdict struct {
	Verdict string   `json:"verdict"` // PASS|FAIL|UNKNOWN
	Class   string   `json:"class"`
	Missing []string `json:"missing,omitempty"`
	Reason  string   `json:"reason,omitempty"`
}

func JudgeCredEnvInjection(present map[string]bool, rejected string) CredEnvVerdict {
	r := strings.ToLower(rejected)
	credRejected := strings.Contains(r, "cred_spawn_rejected") ||
		strings.Contains(r, "spawn_credential_config_invalid") ||
		strings.Contains(r, "spawn_lease_token_") ||
		strings.Contains(r, "cred_dispatch_disabled")
	if present == nil {
		if credRejected {
			return CredEnvVerdict{Verdict: "FAIL", Class: "spawn_rejected_cred", Reason: "cred rejection, injection presence unknown"}
		}
		return CredEnvVerdict{Verdict: "UNKNOWN", Class: "injection_unknown", Reason: "presence not sampled"}
	}
	var missing []string
	for _, k := range credEnvKeys {
		if !present[k] {
			missing = append(missing, k)
		}
	}
	switch {
	case credRejected:
		return CredEnvVerdict{Verdict: "FAIL", Class: "spawn_rejected_cred", Missing: missing, Reason: "spawn rejected on cred grounds"}
	case len(missing) == len(credEnvKeys):
		return CredEnvVerdict{Verdict: "FAIL", Class: "injection_missing", Missing: missing, Reason: "no session cred env injected"}
	case len(missing) > 0:
		return CredEnvVerdict{Verdict: "FAIL", Class: "injection_partial", Missing: missing, Reason: "partial cred env injection"}
	default:
		return CredEnvVerdict{Verdict: "PASS", Class: "injection_ok"}
	}
}
