package dashcollect

// Component health facts (E1 dash->DB): backends.json is configuration, not
// health. The only health source the collector can read without probing is
// the provider-status JSON contract (same files dash discovery reads:
// <dir>/<provider>.json with backends[].{name,state,health_ok,sessions}).
// dashcollect deliberately parses that frozen contract itself instead of
// importing internal/dash or internal/providerstatus (providerstatus aliases
// dash types; dash is the consumer of this package's output, importing it
// here would invert the dependency).
//
// Every component row carries the verdict in metadata:
//   health_state:       online | offline | unknown
//   health_source:      provider_status | provider_status_stale | none
//   health_observed_at: provider file updated_at (unix s, 0 = never observed)
//   health_checked_at:  collector pass time (unix s)
//   source:             backends | provider_status (row origin / total scope)
//
// The backends.state column only allows active|draining|disabled (schema
// CHECK), so it is the coarse projection: online->active (draining stays
// draining), offline/unknown->disabled. Read sides must use health_state for
// online; state=active alone is no longer minted without a health fact.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// ProviderHealthFreshAfterS mirrors dash.providerStatusStaleAfter (5m): a
// provider file older than this is last-known, not current health.
const ProviderHealthFreshAfterS int64 = 300

type providerStatusFile struct {
	Provider  string `json:"provider"`
	Kind      string `json:"kind"`
	UpdatedAt int64  `json:"updated_at"`
	Backends  []struct {
		Name     string `json:"name"`
		State    string `json:"state"`
		HealthOK bool   `json:"health_ok"`
		Priority int    `json:"priority"`
		Sessions *struct {
			Active *int64 `json:"active"`
			Max    *int   `json:"max"`
		} `json:"sessions"`
		Lease *struct {
			Role string `json:"role"`
		} `json:"lease"`
	} `json:"backends"`
}

type providerHealth struct {
	name      string
	provider  string
	kind      string // resident|leased (normalized)
	updatedAt int64
	state     string
	healthOK  bool
	priority  int
	sessions  *int64
	maxSess   *int
	hasLease  bool
}

// resolveProviderStatusDirs: explicit dirs win; nil derives env override +
// lease-file sibling provider-status/ dirs + the dash discovery defaults
// (colab-lab state/provider-status, ~/.config/bridge/provider-status.d).
// §2.1 2026-12-25 production readback: publisher writes under colab-lab
// state, dash discovery scans it, collector derivation did not — every
// pool's online stayed UNKNOWN. Default dirs are only added when they
// exist, so tests/hosts without them keep the old isolation. An explicit
// empty slice disables health collection (tests).
func resolveProviderStatusDirs(opts Options) []string {
	if opts.ProviderStatusDirs != nil {
		return opts.ProviderStatusDirs
	}
	if v := strings.TrimSpace(os.Getenv("BRIDGE_PROVIDER_STATUS_DIR")); v != "" {
		return []string{v}
	}
	if v := strings.TrimSpace(os.Getenv("COLAB_LAB_PROVIDER_STATUS_DIR")); v != "" {
		return []string{v}
	}
	dirs := ProviderStatusDirsFor(opts.ColabLeasePath, opts.KaggleLeasePath,
		opts.ModelScopeLeasePath, opts.ModelScopeAILeasePath, opts.LeasesPath)
	seen := map[string]bool{}
	for _, d := range dirs {
		seen[d] = true
	}
	addExisting := func(dir string) {
		if dir == "" || seen[dir] {
			return
		}
		if st, err := os.Stat(dir); err == nil && st.IsDir() {
			seen[dir] = true
			dirs = append(dirs, dir)
		}
	}
	if stateDir := strings.TrimSpace(os.Getenv("COLAB_LAB_STATE")); stateDir != "" {
		addExisting(filepath.Join(stateDir, "provider-status"))
	} else if home, err := os.UserHomeDir(); err == nil && home != "" {
		addExisting(filepath.Join(home, ".local", "state", "colab-lab", "provider-status"))
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		addExisting(filepath.Join(home, ".config", "bridge", "provider-status.d"))
	}
	return dirs
}

// ProviderStatusDirsFor derives provider-status dirs from lease-file
// locations (sibling provider-status/ dirs), shared by collect-dash and
// import-dash so both stamp the same health facts.
func ProviderStatusDirsFor(leasePaths ...string) []string {
	var dirs []string
	seen := map[string]bool{}
	for _, p := range leasePaths {
		if strings.TrimSpace(p) == "" {
			continue
		}
		dir := filepath.Join(filepath.Dir(p), "provider-status")
		if !seen[dir] {
			seen[dir] = true
			dirs = append(dirs, dir)
		}
	}
	return dirs
}

// loadProviderHealth reads provider-status dirs. Missing dirs/files and
// malformed JSON are "no health fact", never an error that blocks collection.
// Same provider in several dirs: newest updated_at wins (dash rule). Same
// backend name from several providers: newest observation wins, tie broken
// by health_ok so an offline history entry cannot mask a live one.
// providerRoster is one provider file's roster fact: when it was published
// and how many backends it lists. A fresh roster is authoritative for its
// pool: a leased config row absent from it is offline, not unknown.
type providerRoster struct {
	updatedAt int64
	backends  int
}

func loadProviderHealth(dirs []string) (map[string]providerHealth, map[string]providerRoster) {
	byProvider := map[string]providerStatusFile{}
	var order []string
	for _, dir := range dirs {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			continue
		}
		ents, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		names := []string{}
		for _, e := range ents {
			if !e.IsDir() && strings.EqualFold(filepath.Ext(e.Name()), ".json") {
				names = append(names, e.Name())
			}
		}
		sort.Strings(names)
		for _, name := range names {
			raw, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil || len(strings.TrimSpace(string(raw))) == 0 {
				continue
			}
			var st providerStatusFile
			if json.Unmarshal(raw, &st) != nil {
				continue
			}
			st.Provider = strings.TrimSpace(st.Provider)
			if st.Provider == "" {
				st.Provider = strings.TrimSuffix(name, filepath.Ext(name))
			}
			key := strings.ToLower(st.Provider)
			if prev, ok := byProvider[key]; ok {
				if st.UpdatedAt > prev.UpdatedAt {
					byProvider[key] = st
				}
				continue
			}
			byProvider[key] = st
			order = append(order, key)
		}
	}
	out := map[string]providerHealth{}
	rosters := map[string]providerRoster{}
	for _, key := range order {
		st := byProvider[key]
		rosters[key] = providerRoster{updatedAt: st.UpdatedAt, backends: len(st.Backends)}
		kind := normalizeProviderKind(st)
		for _, b := range st.Backends {
			name := strings.TrimSpace(b.Name)
			if name == "" {
				continue
			}
			h := providerHealth{
				name: name, provider: st.Provider, kind: kind, updatedAt: st.UpdatedAt,
				state:    strings.ToLower(strings.TrimSpace(b.State)),
				healthOK: b.HealthOK, priority: b.Priority, hasLease: b.Lease != nil,
			}
			if b.Sessions != nil {
				h.sessions, h.maxSess = b.Sessions.Active, b.Sessions.Max
			}
			lk := strings.ToLower(name)
			if prev, ok := out[lk]; !ok || h.updatedAt > prev.updatedAt ||
				(h.updatedAt == prev.updatedAt && h.healthOK && !prev.healthOK) {
				out[lk] = h
			}
		}
	}
	return out, rosters
}

func normalizeProviderKind(st providerStatusFile) string {
	switch strings.ToLower(strings.TrimSpace(st.Kind)) {
	case "resident":
		return "resident"
	case "leased":
		return "leased"
	}
	for _, b := range st.Backends {
		if b.Lease != nil {
			return "leased"
		}
	}
	return "resident"
}

// healthVerdict maps one provider observation to online|offline|unknown at
// pass time nowS. Stale or timestamp-less files are unknown: last-known
// health must not be republished as current.
func healthVerdict(h providerHealth, nowS int64) (state, source string) {
	if h.updatedAt <= 0 || nowS-h.updatedAt > ProviderHealthFreshAfterS {
		return "unknown", "provider_status_stale"
	}
	if h.healthOK && h.state != "offline" {
		return "online", "provider_status"
	}
	return "offline", "provider_status"
}

func componentMeta(c *bridgedb.DashComponent) map[string]any {
	m := map[string]any{}
	if strings.TrimSpace(c.MetadataJSON) != "" {
		_ = json.Unmarshal([]byte(c.MetadataJSON), &m)
	}
	return m
}

func setComponentHealth(c *bridgedb.DashComponent, h *providerHealth, nowS int64) {
	meta := componentMeta(c)
	health, source := "unknown", "none"
	var observedAt int64
	if h != nil {
		health, source = healthVerdict(*h, nowS)
		observedAt = h.updatedAt
		meta["provider"] = h.provider
		meta["provider_state"] = h.state
		if h.sessions != nil {
			meta["sessions"] = *h.sessions
		}
		if h.maxSess != nil && *h.maxSess > 0 {
			c.MaxSessions = *h.maxSess
		}
	}
	meta["health_state"] = health
	meta["health_source"] = source
	meta["health_observed_at"] = observedAt
	meta["health_checked_at"] = nowS
	if _, ok := meta["source"]; !ok {
		meta["source"] = "backends"
	}
	raw, _ := json.Marshal(meta)
	c.MetadataJSON = string(raw)
	switch {
	case health == "online" && h != nil && h.state == "draining":
		c.State = "draining"
	case health == "online":
		c.State = "active"
	default:
		// offline and unknown both project to disabled; health_state in
		// metadata keeps them distinguishable. Never active.
		c.State = "disabled"
	}
	if observedAt > c.UpdatedAt {
		c.UpdatedAt = observedAt
	}
}

// ApplyComponentHealth stamps provider-status health onto config components
// and appends provider-discovered dynamic components that have no
// backends.json card, so DB components_total covers the same config+provider
// scope as the legacy overview total (lease/relay-only dynamic cards remain
// outside this scope and are attributed by the shadow compare). Rows without
// a health fact stay unknown/disabled.
func ApplyComponentHealth(comps []bridgedb.DashComponent, dirs []string, nowMS int64) []bridgedb.DashComponent {
	nowS := nowMS / 1000
	health, rosters := loadProviderHealth(dirs)
	freshRoster := func(provider string) (providerRoster, bool) {
		r, ok := rosters[provider]
		return r, ok && r.updatedAt > 0 && nowS-r.updatedAt <= ProviderHealthFreshAfterS
	}
	seen := map[string]bool{}
	out := make([]bridgedb.DashComponent, 0, len(comps)+len(health))
	for _, c := range comps {
		name := strings.ToLower(strings.TrimSpace(c.Name))
		meta := componentMeta(&c)
		runtimeKind, _ := meta["runtime_kind"].(string)
		runtimeKind = strings.ToLower(strings.TrimSpace(runtimeKind))
		// Mirror legacy card suppression (dash.go suppressed): when
		// colab lease/provider cards exist, kind=colab config cards
		// (incl. the historical "colab" single card) yield. Collecting
		// the suppressed row inflates DB total by 1 and, with no
		// provider backend of that name, pins health unknown forever.
		if runtimeKind == "colab" || name == "colab" {
			if r, ok := freshRoster("colab"); ok && r.backends > 0 {
				// Yield like legacy: do not mark seen, so a provider
				// backend of the same name is appended as the dynamic
				// row below (config card out, provider card in).
				continue
			}
		}
		seen[name] = true
		if h, ok := health[name]; ok {
			setComponentHealth(&c, &h, nowS)
		} else if r, ok := freshRoster(runtimeKind); ok &&
			(runtimeKind == "kaggle" || runtimeKind == "modelscope") {
			// Absent from a fresh authoritative roster: offline is a
			// health fact, unknown would block convergence forever
			// for decommissioned config rows. Stale/missing roster
			// keeps unknown below.
			h := providerHealth{name: c.Name, provider: runtimeKind,
				updatedAt: r.updatedAt, state: "offline"}
			setComponentHealth(&c, &h, nowS)
			m := componentMeta(&c)
			m["health_source"] = "provider_status_absent"
			raw, _ := json.Marshal(m)
			c.MetadataJSON = string(raw)
		} else if isLocal, _ := meta["local"].(bool); isLocal {
			// Legacy口径: router.healthy synthesizes OK for b.Local
			// unconditionally (internal/router/router.go:549, no probe:
			// the local backend executes on this host). Mirroring it is
			// the only way local/components_online can ever converge;
			// unknown here blocks the evidence gate forever. Remote
			// resident rows (local=false) stay unknown below.
			h := providerHealth{name: c.Name, provider: "local",
				updatedAt: nowS, state: "healthy", healthOK: true}
			setComponentHealth(&c, &h, nowS)
			m := componentMeta(&c)
			m["health_source"] = "local_synthetic"
			raw, _ := json.Marshal(m)
			c.MetadataJSON = string(raw)
		} else {
			setComponentHealth(&c, nil, nowS)
		}
		out = append(out, c)
	}
	var dynamic []string
	for name := range health {
		if !seen[name] {
			dynamic = append(dynamic, name)
		}
	}
	sort.Strings(dynamic)
	for _, name := range dynamic {
		h := health[name]
		kind := h.kind
		runtimeKind := kind
		switch strings.ToLower(h.provider) {
		case "colab", "kaggle", "modelscope":
			runtimeKind = strings.ToLower(h.provider)
			kind = "leased"
		}
		meta, _ := json.Marshal(map[string]any{
			"provider": h.provider, "runtime_kind": runtimeKind,
			"local": false, "source": "provider_status",
		})
		c := bridgedb.DashComponent{
			Name: h.name, Kind: kind, Priority: h.priority,
			SessionEnabled: true, ExecEnabled: true,
			UpdatedAt: nowS, MetadataJSON: string(meta),
		}
		setComponentHealth(&c, &h, nowS)
		out = append(out, c)
	}
	return out
}
