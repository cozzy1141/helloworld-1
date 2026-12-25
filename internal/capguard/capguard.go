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

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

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

// flagExprAllowlist exempts specific flag definitions whose name is
// not a string literal (concatenation, variable, constant
// identifier, function call) from the AST rule "non-literal flag
// name with a non-zero literal default must be allowlisted": the
// scan cannot tell whether such a flag is a capacity ceiling, so
// each exemption must state why it is not one (or why its non-zero
// default is an explicit operator/measured limit, not a
// bridge-invented cap). Keyed by repo-relative file + the name
// expression text exactly as rendered in the violation message.
// Prefer a literal name over an entry here.
var flagExprAllowlist = []struct {
	File     string
	NameExpr string
	Reason   string
	Review   string
}{}

// deployConfigAllowlist exempts specific deploy config files (compose /
// systemd unit / env, see ScanDeployConfig) from the "must be 0" scan.
// Keyed by repo-relative path. Same bar as the other allowlists: a
// reason and a review trigger, or the entry does not belong here.
var deployConfigAllowlist = []struct {
	Path   string
	Reason string
	Review string
}{
	// No entries yet: every compose/unit/env file currently in deploy/
	// passes the scan without exemption (verified when this scan was
	// added). Add an entry only for a value that is explicit operator
	// configuration for one named deployment, never a shipped default.
}

// Capacity assignment patterns for deploy config files. Each matches a
// capacity name bound to a positive integer literal, in the spellings
// compose, systemd units and env files use:
//
//	BRIDGE_MAX_SESSIONS=4            env file / compose environment list
//	BRIDGE_MAX_SESSIONS: 4           compose environment map
//	- BRIDGE_MAX_SESSIONS=${X:-4}    compose default expansion (baked-in 4)
//	Environment=BRIDGE_MAX_JOBS=4     systemd unit
//	max_concurrent: 2                compose / yaml config
//	MAX_SESSIONS=5                   env file
//	-max-sessions 6                  systemd ExecStart flag
//	-max-sessions=6                  flag equals form
//	BRIDGE_SESSION_MAX_CEILING=4     ceiling var (not BRIDGE_MAX_* prefixed)
//	RELAY_MAX_CONNS=4                conn cap var family (*_MAX_CONN(S))
//	CODEG_MCP_RELAY_MAX_CONN: "${CODEG_MCP_RELAY_MAX_CONN:-4}"
//	BRIDGE_MAX_SESSIONS: '4'         single-quoted compose value
//	- BRIDGE_MAX_SESSIONS=${X-4}     default expansion without colon
//
// Zero (unlimited), ${VAR} and ${VAR:-0} do not match. BRIDGE_MAX_OUTPUT
// (byte budget) is exempted via templateVarAllowlist, shared with the
// template scan.
var (
	deployCapAssign = regexp.MustCompile(`\b(BRIDGE_MAX_[A-Z_]+|BRIDGE_SESSION_MAX_CEILING|(?:[A-Z][A-Z0-9_]*_)?MAX_CONNS?|MAX_SESSIONS|MAX_CONCURRENT|CONCURRENCY|max_sessions|max_concurrent|concurrency|maxConcurrent|maxSessions)"?\s*[:=]\s*["']?(\$\{[^}]*?[:=-]["']?)?([1-9][0-9]*)`)
	deployCapFlag   = regexp.MustCompile(`-(max-jobs|max-sessions|max-concurrent|max-conns|max-batch|session-max-ceiling)[\s=]+([1-9][0-9]*)\b`)
)

// isDeployConfigFile reports whether a deploy/ file is a non-template
// config surface: compose yaml, systemd unit, env file, JSON/conf/cron
// config, or an extensionless env-style file. *.example templates are
// already covered by the template scan and are excluded here so each
// file has one owner scan (*.example.json is not *.example-suffixed, so
// it lands here; the canary JSON is exempted by templatePathAllowlist,
// which this scan also honours). Extensionless files are included
// because env files are often extensionless; scripts among them are
// only red if they bake in a positive capacity assignment, which is
// exactly the cap being guarded (a ${VAR:-0} default stays green).
func isDeployConfigFile(base string) bool {
	if strings.HasSuffix(base, ".example") {
		return false
	}
	switch {
	case strings.HasSuffix(base, ".yml"), strings.HasSuffix(base, ".yaml"),
		strings.HasSuffix(base, ".service"), strings.HasSuffix(base, ".timer"),
		strings.HasSuffix(base, ".env"), strings.HasSuffix(base, ".json"),
		strings.HasSuffix(base, ".conf"), strings.HasSuffix(base, ".cron"):
		return true
	case !strings.Contains(base, "."):
		return true
	}
	return false
}

// ScanDeployConfig walks <root>/deploy and returns one violation string
// per baked-in positive capacity value in a compose / systemd unit /
// env config file (see isDeployConfigFile). It is the non-template
// counterpart of the template scan in capguard_test.go: a cap written
// into compose.control.yml or a .service unit ships exactly like a cap
// in a template, so it is held to the same 0 = unlimited rule.
func ScanDeployConfig(root string) ([]string, error) {
	allowedVars := map[string]bool{}
	for _, e := range templateVarAllowlist {
		allowedVars[e.Var] = true
	}
	allowedPaths := map[string]bool{}
	for _, e := range deployConfigAllowlist {
		allowedPaths[e.Path] = true
	}
	for _, e := range templatePathAllowlist {
		allowedPaths[e.Path] = true
	}

	var violations []string
	err := filepath.WalkDir(filepath.Join(root, "deploy"), func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !isDeployConfigFile(d.Name()) {
			return nil
		}
		rel, _ := filepath.Rel(root, path)
		rel = filepath.ToSlash(rel)
		if allowedPaths[rel] {
			return nil
		}
		data, rerr := os.ReadFile(path)
		if rerr != nil {
			return rerr
		}
		for i, line := range strings.Split(string(data), "\n") {
			for _, m := range deployCapAssign.FindAllStringSubmatch(line, -1) {
				if allowedVars[m[1]] {
					continue
				}
				violations = append(violations, rel+":"+strconv.Itoa(i+1)+": "+m[1]+"="+m[3]+" in deploy config, want 0 (0 = unlimited)")
			}
			for _, m := range deployCapFlag.FindAllStringSubmatch(line, -1) {
				violations = append(violations, rel+":"+strconv.Itoa(i+1)+": -"+m[1]+" "+m[2]+" in deploy config, want 0 (0 = unlimited)")
			}
		}
		return nil
	})
	return violations, err
}

