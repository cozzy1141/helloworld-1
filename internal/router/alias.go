package router

import (
	"net/url"
	"strings"

	"github.com/stickland1101/bridge/internal/backendname"
	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/sched"
)

// Backend endpoint alias folding (Kaggle §3.1, 2026-12-24).
//
// backends.json may carry several entries pointing at the same relay
// endpoint (host:port) under different names — live example: 7 kaggle
// entries over 5 ports, kaggle-probe=kaggle-balsercamps on 19018 and
// kaggle=kaggle-balsercamps-2 on 19020. Counting/enumerating entries
// instead of endpoints inflates the machine count and repeats the same
// endpoint in saturation/decision-log rejection segments.
//
// Folding happens when a Router is constructed (Load) and again,
// idempotently, at the selection layer ordered() behind
// CandidatesFor/QueuedCandidatesFor/All/AllDue, so Config().Backends,
// candidates, queue rows and preflight rejection segments are all
// per-endpoint. LoadConfig stays raw so the settings page still shows
// what is on disk; removing the alias entries from backends.json
// remains a config cleanup owned by the deploy claim, and the
// load-time BACKEND-ALIAS-FOLD warning keeps the duplication visible
// until then.

// endpointKey returns the host:port identity of a backend URL. Empty or
// unparseable URLs (local backends) return "" and never fold.
func endpointKey(rawURL string) string {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return ""
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		return ""
	}
	return strings.ToLower(u.Host)
}

// aliasGroup is one endpoint with every config entry pointing at it.
type aliasGroup struct {
	endpoint string
	entries  []client.Backend
}

// groupByEndpoint groups backends by endpoint key, preserving first-seen
// endpoint order and config order inside each group. Backends without an
// endpoint key form singleton groups keyed by name and never fold.
func groupByEndpoint(bs []client.Backend) []aliasGroup {
	var groups []aliasGroup
	index := map[string]int{}
	for _, b := range bs {
		key := endpointKey(b.URL)
		if key == "" || b.Local {
			groups = append(groups, aliasGroup{entries: []client.Backend{b}})
			continue
		}
		// Entries that differ in kind, env tier, channel or provider
		// are not the same candidate even on one endpoint (pool vs
		// resident, prod vs backtest, distinct channel-health
		// channels sharing one relay URL): keep them apart rather
		// than silently merging admission semantics.
		gk := key + "\x00" + strings.ToLower(strings.TrimSpace(b.Kind)) +
			"\x00" + strings.ToLower(strings.TrimSpace(b.EnvTier)) +
			"\x00" + strings.ToLower(strings.TrimSpace(b.ChannelID)) +
			"\x00" + strings.ToLower(strings.TrimSpace(b.Provider))
		if i, ok := index[gk]; ok {
			groups[i].entries = append(groups[i].entries, b)
			continue
		}
		index[gk] = len(groups)
		groups = append(groups, aliasGroup{endpoint: key, entries: []client.Backend{b}})
	}
	return groups
}

// canonicalScore ranks entries inside one endpoint group. A leased-pool
// entry (kind set) beats a bare probe entry, and a real slot name beats
// a *-probe name; ties keep config order (first wins).
func canonicalScore(b client.Backend) int {
	score := 0
	if strings.TrimSpace(b.Kind) != "" {
		score += 2
	}
	if !strings.HasSuffix(strings.ToLower(strings.TrimSpace(b.Name)), "-probe") {
		score++
	}
	return score
}

// foldGroup merges one endpoint group into a single candidate. The
// canonical entry keeps its identity; folded names land in Aliases so
// want/only/order matching by any alias still resolves to this endpoint.
// Capability flags merge conservatively: session/exec are OR-ed, the
// concurrency cap takes the max, canary takes the most restrictive.
func foldGroup(g aliasGroup) client.Backend {
	if len(g.entries) == 1 {
		return g.entries[0]
	}
	canon := 0
	for i := 1; i < len(g.entries); i++ {
		if canonicalScore(g.entries[i]) > canonicalScore(g.entries[canon]) {
			canon = i
		}
	}
	out := g.entries[canon]
	for i, b := range g.entries {
		if i == canon {
			continue
		}
		out.Aliases = append(out.Aliases, b.Name)
		out.Session = out.Session || b.Session
		out.Exec = out.Exec || b.Exec
		if b.MaxConcurrent > out.MaxConcurrent {
			out.MaxConcurrent = b.MaxConcurrent
		}
		if b.Priority > out.Priority {
			out.Priority = b.Priority
		}
		if out.Kind == "" {
			out.Kind = b.Kind
		}
		if out.FallbackURL == "" {
			out.FallbackURL = b.FallbackURL
		}
		// canonical 缺凭据而别名条目有：补空，避免折叠后探活丢 token。
		if out.Token == "" {
			out.Token = b.Token
		}
		if out.TokenEnv == "" {
			out.TokenEnv = b.TokenEnv
		}
		if out.TokenFile == "" {
			out.TokenFile = b.TokenFile
		}
		if canaryRank(b.Canary) > canaryRank(out.Canary) {
			out.Canary = b.Canary
		}
		for _, a := range b.Agents {
			found := false
			for _, have := range out.Agents {
				if have == a {
					found = true
					break
				}
			}
			if !found {
				out.Agents = append(out.Agents, a)
			}
		}
	}
	return out
}

func canaryRank(c string) int {
	switch strings.ToLower(strings.TrimSpace(c)) {
	case "", "pass":
		return 0
	case "pending":
		return 1
	default: // fail and unknown values block admission
		return 2
	}
}

// foldAliases collapses same-endpoint entries into one candidate each.
func foldAliases(bs []client.Backend) []client.Backend {
	groups := groupByEndpoint(bs)
	out := make([]client.Backend, 0, len(groups))
	for _, g := range groups {
		out = append(out, foldGroup(g))
	}
	return out
}

// logAliasFolds emits one machine-readable warning per folded endpoint
// at config load: endpoint, kept canonical name, folded alias names.
func logAliasFolds(bs []client.Backend) {
	for _, g := range groupByEndpoint(bs) {
		if len(g.entries) < 2 {
			continue
		}
		folded := foldGroup(g)
		Logf("BACKEND-ALIAS-FOLD endpoint=%s canonical=%s aliases=%v action=fold-one-candidate",
			g.endpoint, folded.Name, folded.Aliases)
	}
}

// BackendMatchesName reports whether name names this backend, by its
// canonical name or any folded alias.
func BackendMatchesName(b client.Backend, name string) bool {
	if backendname.Equal(b.Name, name) {
		return true
	}
	for _, a := range b.Aliases {
		if backendname.Equal(a, name) {
			return true
		}
	}
	return false
}

// orderIndexFor is RoutingPolicy.OrderIndex over canonical+alias names,
// so an order list naming a folded alias still admits the endpoint.
func orderIndexFor(rp sched.RoutingPolicy, b client.Backend) int {
	if i := rp.OrderIndex(b.Name); i >= 0 {
		return i
	}
	for _, a := range b.Aliases {
		if i := rp.OrderIndex(a); i >= 0 {
			return i
		}
	}
	return -1
}

// routingTierFor is RoutingTier over canonical+alias names.
func routingTierFor(order []string, b client.Backend) int {
	tier := RoutingTier(order, b.Name)
	for _, a := range b.Aliases {
		if t := RoutingTier(order, a); t < tier {
			tier = t
		}
	}
	return tier
}
