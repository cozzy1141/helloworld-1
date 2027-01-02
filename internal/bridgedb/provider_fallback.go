package bridgedb

// Provider fallback persistent decision surface (provider-fallback 2027-01-02).
// Ticker Decide(normal) result embedded in channel_probe_ticks.summary_json
// under "provider_fallback" with literal event strings for true-row probes:
// provider_fallback_effective=<ch> / provider_all_down=1 /
// provider_recovered_primary=<ch>. Missing/stale explicit, never ok.

import (
	"context"
	"database/sql"
	"encoding/json"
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

type ProviderFallbackState struct {
	Primary       string   `json:"primary,omitempty"`
	Effective     string   `json:"effective,omitempty"`
	Action        string   `json:"action,omitempty"`
	Alert         bool     `json:"alert,omitempty"`
	Degraded      bool     `json:"degraded,omitempty"`
	Rejected      []string `json:"rejected,omitempty"`
	Event         string     `json:"event,omitempty"`
	GeneratedAtMS int64    `json:"generated_at_ms,omitempty"`
	Status        string   `json:"status,omitempty"`
}

func (p *ProviderFallbackState) deriveStatus() string {
	switch {
	case p.Action == "no_dispatch":
		return ProviderFallbackStatusAllDown
	case p.Effective != "" && p.Primary != "" && p.Effective != p.Primary:
		return ProviderFallbackStatusDegraded
	case p.Effective == "" && p.Primary == "":
		return ProviderFallbackStatusNoData
	default:
		return ProviderFallbackStatusOK
	}
}

func MarshalChannelProbeSummaryJSONWithFallback(warnings, errors []string, pf *ProviderFallbackState) string {
	var doc struct {
		Warnings         []string               `json:"warnings,omitempty"`
		Errors           []string               `json:"errors,omitempty"`
		ProviderFallback *ProviderFallbackState `json:"provider_fallback,omitempty"`
	}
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

func scanProviderFallback(rows *sql.Rows) (*ProviderFallbackState, int64, error) {
	defer rows.Close()
	for rows.Next() {
		var finished int64
		var summary string
		if err := rows.Scan(&finished, &summary); err != nil {
			return nil, 0, err
		}
		var doc struct {
			ProviderFallback *ProviderFallbackState `json:"provider_fallback"`
		}
		if json.Unmarshal([]byte(summary), &doc) == nil && doc.ProviderFallback != nil {
			pf := doc.ProviderFallback
			if pf.GeneratedAtMS == 0 {
				pf.GeneratedAtMS = finished
			}
			return pf, finished, nil
		}
	}
	return nil, 0, rows.Err()
}

const providerFallbackQuery = `SELECT finished_at_ms,summary_json FROM channel_probe_ticks
	ORDER BY finished_at_ms DESC, tick_id DESC LIMIT 32`

func (s *Store) LatestProviderFallback(ctx context.Context) (ProviderFallbackState, bool, error) {
	rows, err := s.db.QueryContext(ctx, providerFallbackQuery)
	if err != nil {
		return ProviderFallbackState{}, false, err
	}
	pf, _, err := scanProviderFallback(rows)
	if err != nil || pf == nil {
		return ProviderFallbackState{}, false, err
	}
	pf.Status = pf.deriveStatus()
	return *pf, true, nil
}

func ReadProviderFallbackLatest(ctx context.Context, dbPath string, nowMS, maxAgeMS int64) (ProviderFallbackState, error) {
	if maxAgeMS <= 0 {
		maxAgeMS = DefaultChannelProbeMaxAgeMS
	}
	if nowMS <= 0 {
		nowMS = time.Now().UnixMilli()
	}
	db, found, err := openChannelProbePassive(dbPath)
	if err != nil {
		return ProviderFallbackState{Status: ProviderFallbackStatusError}, err
	}
	if !found {
		return ProviderFallbackState{Status: ProviderFallbackStatusNoData}, nil
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, providerFallbackQuery)
	if err != nil {
		// missing table (probe never injected) reads as no_data, other
		// errors (corrupt db) stay error: distinguish by sqlite message.
		if isNoSuchTable(err) {
			return ProviderFallbackState{Status: ProviderFallbackStatusNoData}, nil
		}
		return ProviderFallbackState{Status: ProviderFallbackStatusError}, err
	}
	pf, finished, err := scanProviderFallback(rows)
	if err != nil {
		return ProviderFallbackState{Status: ProviderFallbackStatusError}, err
	}
	if pf == nil {
		return ProviderFallbackState{Status: ProviderFallbackStatusNoData}, nil
	}
	if nowMS-finished > maxAgeMS {
		pf.Status = ProviderFallbackStatusStale
		return *pf, nil
	}
	pf.Status = pf.deriveStatus()
	return *pf, nil
}

func isNoSuchTable(err error) bool {
	return err != nil && contains(err.Error(), "no such table")
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
