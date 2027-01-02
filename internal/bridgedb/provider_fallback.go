package bridgedb

// Provider fallback persistent decision surface (provider-fallback 2027-01-02).
// The channelhealth ticker runs Decide(normal) every tick and embeds the
// result in channel_probe_ticks.summary_json under "provider_fallback";
// dash and keeper read it back here. No new table: the tick row is the
// durable event, its summary carries the literal true-row event string
// (provider_fallback_effective=<ch> / provider_all_down=1 /
// provider_recovered_primary=<ch>). Missing/stale is explicit, never ok.

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"time"
)

const (
	ProviderFallbackStatusOK       = "ok"
	ProviderFallbackStatusDegraded = "degraded"
	ProviderFallbackStatusAllDown  = "all_down"
	ProviderFallbackStatusNoData   = "no_data"
	ProviderFallbackStatusStale    = "stale"
	ProviderFallbackStatusError    = "error"
)

// ProviderFallbackState is one Decide outcome persisted on a probe tick.
type ProviderFallbackState struct {
	Primary       string   `json:"primary,omitempty"`
	Effective     string   `json:"effective,omitempty"`
	Action        string   `json:"action,omitempty"` // dispatch | no_dispatch
	Alert         bool     `json:"alert,omitempty"`
	Degraded      bool     `json:"degraded,omitempty"`
	Rejected      []string `json:"rejected,omitempty"`
	Event         string   `json:"event,omitempty"`
	GeneratedAtMS int64    `json:"generated_at_ms,omitempty"`
	// Status is derived on read (ok|degraded|all_down|no_data|stale|error),
	// never persisted as truth.
	Status string `json:"status,omitempty"`
}

func (p *ProviderFallbackState) deriveStatus() string {
	if p == nil || (p.Action == "" && p.Effective == "" && p.Primary == "") {
		return ProviderFallbackStatusNoData
	}
	if p.Action == "no_dispatch" {
		return ProviderFallbackStatusAllDown
	}
	if p.Effective != "" && p.Primary != "" && p.Effective != p.Primary {
		return ProviderFallbackStatusDegraded
	}
	return ProviderFallbackStatusOK
}

// MarshalChannelProbeSummaryJSONWithFallback is MarshalChannelProbeSummaryJSON
// plus the provider-fallback decision embedded in the same bounded document.
func MarshalChannelProbeSummaryJSONWithFallback(warnings, errors []string, pf *ProviderFallbackState) string {
	var doc struct {
		Warnings         []string               `json:"warnings,omitempty"`
		Errors           []string               `json:"errors,omitempty"`
		ProviderFallback *ProviderFallbackState `json:"provider_fallback,omitempty"`
	}
	// Reuse the bounded truncation by round-tripping the base document.
	base := MarshalChannelProbeSummaryJSON(warnings, errors)
	_ = json.Unmarshal([]byte(base), &doc)
	if pf != nil {
		cp := *pf
		cp.Status = ""
		if len(cp.Rejected) > 16 {
			cp.Rejected = cp.Rejected[:16]
		}
		doc.ProviderFallback = &cp
	}
	raw, err := json.Marshal(doc)
	if err != nil || len(raw) > channelProbeMaxSummary {
		return base
	}
	return string(raw)
}

func parseProviderFallbackSummary(summary string) (*ProviderFallbackState, bool) {
	var doc struct {
		ProviderFallback *ProviderFallbackState `json:"provider_fallback"`
	}
	if err := json.Unmarshal([]byte(summary), &doc); err != nil || doc.ProviderFallback == nil {
		return nil, false
	}
	return doc.ProviderFallback, true
}


// scanProviderFallback walks newest-first tick summaries and returns the
// first embedded decision with its tick finish time.
func scanProviderFallback(rows *sql.Rows) (*ProviderFallbackState, int64, error) {
	defer rows.Close()
	for rows.Next() {
		var finished int64
		var summary string
		if err := rows.Scan(&finished, &summary); err != nil {
			return nil, 0, err
		}
		if pf, ok := parseProviderFallbackSummary(summary); ok {
			if pf.GeneratedAtMS <= 0 {
				pf.GeneratedAtMS = finished
			}
			return pf, finished, nil
		}
	}
	return nil, 0, rows.Err()
}

// LatestProviderFallback returns the newest persisted decision regardless of
// freshness (ticker recovery detection). found=false when no tick carries one.
func (s *Store) LatestProviderFallback(ctx context.Context) (ProviderFallbackState, bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	rows, err := s.db.QueryContext(ctx, `SELECT finished_at_ms,summary_json FROM channel_probe_ticks
		ORDER BY finished_at_ms DESC, tick_id DESC LIMIT 32`)
	if err != nil {
		return ProviderFallbackState{}, false, fmt.Errorf("provider fallback latest: %w", err)
	}
	pf, _, err := scanProviderFallback(rows)
	if err != nil || pf == nil {
		return ProviderFallbackState{}, false, err
	}
	pf.Status = pf.deriveStatus()
	return *pf, true, nil
}

// ReadProviderFallbackLatest is the passive dash/keeper view: missing DB,
// table, tick or embedded decision is no_data (probe not injected — neutral,
// not an error); older than maxAgeMS is stale (UNKNOWN, old effective is not
// reported as current truth beyond the stale label).
func ReadProviderFallbackLatest(ctx context.Context, dbPath string, nowMS, maxAgeMS int64) (ProviderFallbackState, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if maxAgeMS <= 0 {
		maxAgeMS = DefaultChannelProbeMaxAgeMS
	}
	if nowMS <= 0 {
		nowMS = time.Now().UnixMilli()
	}
	out := ProviderFallbackState{Status: ProviderFallbackStatusNoData}
	db, found, err := openChannelProbePassive(dbPath)
	if err != nil {
		return ProviderFallbackState{Status: ProviderFallbackStatusError}, err
	}
	if !found {
		return out, nil
	}
	defer db.Close()
	var hasTable int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='channel_probe_ticks'`).Scan(&hasTable); err != nil {
		return ProviderFallbackState{Status: ProviderFallbackStatusError}, fmt.Errorf("provider fallback sqlite_master: %w", err)
	}
	if hasTable == 0 {
		return out, nil
	}
	rows, err := db.QueryContext(ctx, `SELECT finished_at_ms,summary_json FROM channel_probe_ticks
		ORDER BY finished_at_ms DESC, tick_id DESC LIMIT 32`)
	if err != nil {
		return ProviderFallbackState{Status: ProviderFallbackStatusError}, fmt.Errorf("provider fallback ticks: %w", err)
	}
	pf, finished, err := scanProviderFallback(rows)
	if err != nil {
		return ProviderFallbackState{Status: ProviderFallbackStatusError}, err
	}
	if pf == nil {
		return out, nil
	}
	if nowMS-finished > maxAgeMS {
		pf.Status = ProviderFallbackStatusStale
		return *pf, nil
	}
	pf.Status = pf.deriveStatus()
	return *pf, nil
}
