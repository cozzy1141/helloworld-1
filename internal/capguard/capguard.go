// Package capguard is the cross-injection-point guard for the
// "no finite cap by default" invariant (PLAN §4.1): every concurrency /
// capacity ceiling bridge invents for itself must default to 0, where
// 0 means unlimited. A positive ceiling is allowed only as an explicit
// operator configuration or a measured external hard limit, never as a
// baked-in default.
//
// History: a kaggle cap of 2/2 deadlocked six lanes and the dynconc
// 18 cap had to be zeroed out by hand; each fix was local, with no
// guard stopping the next injection point (flag default, policy
// default, deploy template, dash enroll form) from reintroducing a
// finite default. This package exists only to hold that guard: the
// tests in capguard_test.go are the enforcement, wired into
// scripts/merge-gate.sh as its own phase.
//
// Scope, deliberately narrow to avoid false positives:
//   - Concurrency/capacity ceilings only. Timeouts, retry counts, byte
//     budgets and display row counts are NOT scanned.
//   - Water marks that never truncate (dynconc Baseline/Min, lanequeue
//     Target/Min/Desired) are not ceilings and are not registered.
//   - External measured limits (dynconc SubqLimit/DS2Limit) are not
//     bridge-invented caps and are not registered; if they ever become
//     self-imposed, register them here and zero them.
//
// Allowlist entries below each carry a reason and a review trigger.
// An entry without both does not belong here.
package capguard

// flagAllowlist exempts specific flag definitions from the AST rule
// "capacity flag default must be the literal 0". Keyed by
// repo-relative file + flag name.
var flagAllowlist = []struct {
	File   string
	Flag   string
	Reason string
	Review string
}{
	{
		File:   "cmd/bridge/relay.go",
		Flag:   "max-conns",
		Reason: "default is int(envInt64(\"BRIDGE_RELAY_MAX_CONNS\", relay.DefaultMaxConns)); the semantic registry asserts relay.DefaultMaxConns == 0, so the baked-in default is still unlimited and only an explicit env value caps it",
		Review: "remove this entry if the flag default becomes a literal; registry test goes red first if DefaultMaxConns ever becomes positive",
	},
}

// templateVarAllowlist exempts specific BRIDGE_MAX_* variables in
// deploy templates from the "must be 0" scan.
var templateVarAllowlist = []struct {
	Var    string
	Reason string
	Review string
}{
	{
		Var:    "BRIDGE_MAX_OUTPUT",
		Reason: "byte budget for a single command's output (8388608), not a concurrency/capacity ceiling; byte caps are out of capguard scope",
		Review: "revisit only if it ever gates session/job admission rather than output truncation",
	},
}

// templatePathAllowlist exempts specific deploy files from the
// template scan. Files outside the scanned set (*.example,
// entrypoint/install scripts under deploy/) and scripts/acceptance-*
// fixtures are not scanned at all: acceptance fixtures deliberately
// pin small explicit capacities to exercise admission paths, which is
// explicit configuration, not a shipped default.
var templatePathAllowlist = []struct {
	Path   string
	Reason string
	Review string
}{
	{
		Path:   "deploy/canary/pi-unicom-probe.json",
		Reason: "explicit canary probe value (max_concurrent: 4) for one named executor, not a default shipped to all executors",
		Review: "remove if the canary file ever becomes a template copied for new executors",
	},
}
