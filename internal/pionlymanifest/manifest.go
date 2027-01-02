// Package pionlymanifest judges the pi-only distributor manifest:
// pi is the only default-on payload; claude/opencode are optional
// manifest loads verified by sha256, fail-closed on mismatch.
package pionlymanifest

type Entry struct {
	Enabled bool
	SHA256  string
}

func Default() map[string]Entry {
	return map[string]Entry{
		"pi":       {Enabled: true},
		"claude":   {Enabled: false},
		"opencode": {Enabled: false},
	}
}

func Judge(m map[string]Entry, name, sha string) string {
	e, ok := m[name]
	if !ok {
		return "pi_only_distributor=reject_unknown"
	}
	if e.SHA256 != "" && sha != e.SHA256 {
		return "pi_only_distributor=reject_sha256"
	}
	if !e.Enabled && (sha == "" || e.SHA256 == "") {
		return "pi_only_distributor=reject_sha256"
	}
	return "pi_only_distributor=ok"
}

// Prunable reports whether an image payload may be pruned; the
// keep-2 whitelist (pi + loader) is never deleted.
var keep2 = map[string]bool{"pi": true, "loader": true}

func Prunable(name string) bool { return !keep2[name] }

// keep2: pi + loader payloads survive image prune.
