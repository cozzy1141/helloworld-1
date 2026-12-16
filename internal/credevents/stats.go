package credevents

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// Bucket is one aggregated label/count pair.
type Bucket struct {
	Key   string `json:"key"`
	Count int64  `json:"count"`
}

// DenialStats summarizes allow/deny decisions for dash: total counts, denial
// distribution by reason code / entry / lane / repo, and recent denials.
type DenialStats struct {
	SinceMS  int64    `json:"since_ms"`
	Total    int64    `json:"total"`
	Allowed  int64    `json:"allowed"`
	Denied   int64    `json:"denied"`
	ByCode   []Bucket `json:"by_code"`
	ByReason []Bucket `json:"by_reason"`
	ByEntry  []Bucket `json:"by_entry"`
	ByLane   []Bucket `json:"by_lane"`
	ByRepo   []Bucket `json:"by_repo"`
	Recent   []Event  `json:"recent_denials"`
}

// RenewalHealth summarizes current capability/lease renewal health: active vs
// expired/revoked capabilities, near-expiry window, renewal counters, near-cap
// capabilities, and recent broker-side renewal refusals.
type RenewalHealth struct {
	NowMS            int64    `json:"now_ms"`
	WindowMS         int64    `json:"window_ms"`
	Total            int64    `json:"total"`
	Active           int64    `json:"active"`
	Expired          int64    `json:"expired"`
	Revoked          int64    `json:"revoked"`
	ExpiringSoon     int64    `json:"expiring_soon"`
	LeaseScoped      int64    `json:"lease_scoped"`
	RenewalsTotal    int64    `json:"renewals_total"`
	NearMaxRenews    int64    `json:"near_max_renews"`
	FailedRenews     int64    `json:"failed_renews_24h"`
	FailedRenewCodes []Bucket `json:"failed_renew_codes"`
	LastRenewAtMS    int64    `json:"last_renew_at_ms,omitempty"`
}

// Overview is the unified query payload for dash /api/creds/audit.
type Overview struct {
	OK          bool          `json:"ok"`
	Degraded    string        `json:"degraded_reason,omitempty"`
	DBPath      string        `json:"db_path,omitempty"`
	Denials     DenialStats   `json:"denials"`
	Renewals    RenewalHealth `json:"renewals"`
	GeneratedMS int64         `json:"generated_ms"`
}

func (s *Store) topBuckets(ctx context.Context, expr, where string, sinceMS int64, limit int) ([]Bucket, error) {
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	q := fmt.Sprintf(`SELECT COALESCE(NULLIF(%s,''),'(none)') AS k, COUNT(*) FROM cred_events WHERE %s AND ts >= ? GROUP BY k ORDER BY COUNT(*) DESC, k ASC LIMIT ?`, expr, where)
	rows, err := s.db.QueryContext(ctx, q, sinceMS, limit)
	if err != nil {
		return nil, fmt.Errorf("credevents: aggregate %s: %w", expr, err)
	}
	defer rows.Close()
	out := make([]Bucket, 0, limit)
	for rows.Next() {
		var b Bucket
		if err := rows.Scan(&b.Key, &b.Count); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// DenialStats queries the append-only event table for the since window.
func (s *Store) DenialStats(ctx context.Context, sinceMS int64, recentLimit int) (DenialStats, error) {
	if s.degraded != "" {
		return DenialStats{SinceMS: sinceMS}, fmt.Errorf("%w: %s", ErrDegraded, s.degraded)
	}
	if sinceMS <= 0 {
		sinceMS = time.Now().Add(-24 * time.Hour).UnixMilli()
	}
	st := DenialStats{SinceMS: sinceMS}
	row := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*),
		        COALESCE(SUM(CASE WHEN decision='allow' THEN 1 ELSE 0 END),0),
		        COALESCE(SUM(CASE WHEN decision='deny' OR result='denied' THEN 1 ELSE 0 END),0)
		 FROM cred_events WHERE ts >= ?`, sinceMS)
	if err := row.Scan(&st.Total, &st.Allowed, &st.Denied); err != nil {
		return st, fmt.Errorf("credevents: denial totals: %w", err)
	}
	const deniedWhere = `(decision='deny' OR result='denied')`
	var err error
	if st.ByCode, err = s.topBuckets(ctx, "code", deniedWhere, sinceMS, 20); err != nil {
		return st, err
	}
	if st.ByReason, err = s.topBuckets(ctx, "reason", deniedWhere, sinceMS, 20); err != nil {
		return st, err
	}
	if st.ByEntry, err = s.topBuckets(ctx, "entry", deniedWhere, sinceMS, 20); err != nil {
		return st, err
	}
	if st.ByLane, err = s.topBuckets(ctx, "lane_id", deniedWhere, sinceMS, 20); err != nil {
		return st, err
	}
	if st.ByRepo, err = s.topBuckets(ctx, "repo", deniedWhere, sinceMS, 20); err != nil {
		return st, err
	}
	if recentLimit <= 0 || recentLimit > 100 {
		recentLimit = 20
	}
	recent, err := s.QueryEvents(ctx, EventQuery{SinceMS: sinceMS, Decision: "deny", Limit: recentLimit})
	if err != nil {
		return st, err
	}
	st.Recent = recent
	return st, nil
}

// RenewalHealth inspects current capability metadata plus recent renewal events.
// nowMS/windowMS zero default to time.Now and one hour.
func (s *Store) RenewalHealth(ctx context.Context, nowMS, windowMS int64) (RenewalHealth, error) {
	if s.degraded != "" {
		return RenewalHealth{NowMS: nowMS}, fmt.Errorf("%w: %s", ErrDegraded, s.degraded)
	}
	if nowMS <= 0 {
		nowMS = s.nowMS()
	}
	if windowMS <= 0 {
		windowMS = int64(time.Hour / time.Millisecond)
	}
	h := RenewalHealth{NowMS: nowMS, WindowMS: windowMS}
	cutoff := nowMS + windowMS
	row := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*),
		        COALESCE(SUM(CASE WHEN status <> 'revoked' AND expires_at > ? THEN 1 ELSE 0 END),0),
		        COALESCE(SUM(CASE WHEN status <> 'revoked' AND expires_at <= ? THEN 1 ELSE 0 END),0),
		        COALESCE(SUM(CASE WHEN status = 'revoked' THEN 1 ELSE 0 END),0),
		        COALESCE(SUM(CASE WHEN status <> 'revoked' AND expires_at > ? AND expires_at <= ? THEN 1 ELSE 0 END),0),
		        COALESCE(SUM(CASE WHEN lease_id <> '' THEN 1 ELSE 0 END),0),
		        COALESCE(SUM(renew_count),0),
		        COALESCE(SUM(CASE WHEN status <> 'revoked' AND expires_at > ? AND max_renews > 0 AND renew_count >= max_renews THEN 1 ELSE 0 END),0),
		        COALESCE(MAX(last_renew_at),0)
		 FROM cred_capabilities`, nowMS, nowMS, nowMS, cutoff, nowMS)
	if err := row.Scan(&h.Total, &h.Active, &h.Expired, &h.Revoked, &h.ExpiringSoon,
		&h.LeaseScoped, &h.RenewalsTotal, &h.NearMaxRenews, &h.LastRenewAtMS); err != nil {
		return h, fmt.Errorf("credevents: renewal health: %w", err)
	}
	failedSince := nowMS - int64(24*time.Hour/time.Millisecond)
	if err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM cred_events WHERE ts >= ? AND event='cap.renew' AND (decision='deny' OR result='denied')`,
		failedSince).Scan(&h.FailedRenews); err != nil {
		return h, fmt.Errorf("credevents: failed renewals: %w", err)
	}
	codes, err := s.topBuckets(ctx, "code", `event='cap.renew' AND (decision='deny' OR result='denied')`, failedSince, 20)
	if err != nil {
		return h, err
	}
	h.FailedRenewCodes = codes
	return h, nil
}

// Overview returns the unified dash query payload (denial distribution +
// renewal health) from one store.
func (s *Store) Overview(ctx context.Context, sinceMS, nowMS, windowMS int64) Overview {
	out := Overview{DBPath: s.path, GeneratedMS: s.nowMS()}
	if s.degraded != "" {
		out.Degraded = s.degraded
		out.Denials = DenialStats{SinceMS: sinceMS, ByCode: []Bucket{}, ByReason: []Bucket{}, ByEntry: []Bucket{}, ByLane: []Bucket{}, ByRepo: []Bucket{}, Recent: []Event{}}
		out.Renewals = RenewalHealth{NowMS: nowMS, WindowMS: windowMS, FailedRenewCodes: []Bucket{}}
		return out
	}
	if sinceMS <= 0 {
		sinceMS = time.Now().Add(-24 * time.Hour).UnixMilli()
	}
	d, derr := s.DenialStats(ctx, sinceMS, 20)
	if derr != nil {
		out.Degraded = derr.Error()
		d = DenialStats{SinceMS: sinceMS, ByCode: []Bucket{}, ByReason: []Bucket{}, ByEntry: []Bucket{}, ByLane: []Bucket{}, ByRepo: []Bucket{}, Recent: []Event{}}
	}
	r, rerr := s.RenewalHealth(ctx, nowMS, windowMS)
	if rerr != nil && out.Degraded == "" {
		out.Degraded = rerr.Error()
	}
	if r.FailedRenewCodes == nil {
		r.FailedRenewCodes = []Bucket{}
	}
	out.OK = out.Degraded == ""
	out.Denials = d
	out.Renewals = r
	return out
}

// NormalizeLimit is used by callers that pass a textual limit.
func NormalizeLimit(raw string, def int) int {
	_ = strings.TrimSpace(raw)
	return def
}
