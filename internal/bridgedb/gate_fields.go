package bridgedb

import "strings"

// GateExecutorCapabilities is the declared-capability vocabulary a gate
// may require reachable. Empty means not declared (UNKNOWN, never
// treated as a capability); validation only rejects declared-but-invalid
// values and self-parenting, so existing rows keep their verdict.
var GateExecutorCapabilities = map[string]bool{
	"actions": true, "colab": true, "resident": true, "instabox": true,
}

func ValidateGateReachabilityFields(t Task) []string {
	var v []string
	if c := strings.TrimSpace(t.GateExecutorCapability); c != "" && !GateExecutorCapabilities[c] {
		v = append(v, "invalid_gate_executor_capability")
	}
	if p := strings.TrimSpace(t.ParentTaskID); p != "" && p == strings.TrimSpace(t.TaskID) {
		v = append(v, "self_parent_task")
	}
	return v
}
