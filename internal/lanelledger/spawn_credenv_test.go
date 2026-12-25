package lanelledger

import "testing"

func TestCredEnv(t *testing.T) {
	full := map[string]bool{"BRIDGE_CRED_TOKEN": true, "BRIDGE_CRED_ID": true, "BRIDGE_CRED_LANE": true, "BRIDGE_CRED_URL": true, "BRIDGE_CRED_LEASE": true}
	if v := JudgeCredEnvInjection(full, ""); v.Verdict != "PASS" || v.Class != "injection_ok" {
		t.Fatalf("full: %+v", v)
	}
	if v := JudgeCredEnvInjection(map[string]bool{}, ""); v.Verdict != "FAIL" || v.Class != "injection_missing" || len(v.Missing) != 5 {
		t.Fatalf("missing: %+v", v)
	}
	partial := map[string]bool{"BRIDGE_CRED_TOKEN": true}
	if v := JudgeCredEnvInjection(partial, ""); v.Verdict != "FAIL" || v.Class != "injection_partial" {
		t.Fatalf("partial: %+v", v)
	}
	if v := JudgeCredEnvInjection(full, "cred_spawn_rejected: lease token invalid"); v.Verdict != "FAIL" || v.Class != "spawn_rejected_cred" {
		t.Fatalf("rejected: %+v", v)
	}
	if v := JudgeCredEnvInjection(nil, ""); v.Verdict != "UNKNOWN" {
		t.Fatalf("nil unknown not 0: %+v", v)
	}
	if v := JudgeCredEnvInjection(full, "checkout_not_ready"); v.Verdict != "PASS" {
		t.Fatalf("non-cred rejected not cred class: %+v", v)
	}
}
