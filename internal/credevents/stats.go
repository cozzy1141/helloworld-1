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

// TrafficBucket is one repo/lane rollup of git traffic rows: request count
// plus lane-facing request/response body bytes.
type TrafficBucket struct {
	Key      string `json:"key"`
	Requests int64  `json:"requests"`
	BytesIn  int64  `json:"bytes_in"`
	BytesOut int64  `json:"bytes_out"`
}

// TrafficAttribution reports how many traffic rows carry each attribution
// field and the resulting completeness percentage. Unknown-token denials
// legitimately have no lane; malformed routes may have no repo either, so the
// rate is reported instead of assuming every row can be attributed.
//
// LaneExempt/RepoExempt count rows whose missing attribution is legitimate
// in principle, so the SLO completeness rate (LaneAdjPct/RepoAdjPct, and
// EvaluateTrafficSLO) deducts them from the denominator instead of letting
// probe noise mask real instrumentation gaps:
//   - lane exempt: lane=” and code in (token-invalid, token-missing,
//     bad-request) — no capability was resolved (unknown/missing token) or
//     routing failed before auth, so no lane exists to record. A
//     bad-request after auth carries its lane and is not counted here.
//   - repo exempt: repo=” and code=bad-request — routing failed before a
//     repo was known. Token denials on a parsed route do carry repo.
//
// Any other row missing lane/repo is attributable-but-unrecorded and counts
// against completeness. AdjPct is 0 when there is no attributable sample;
// consumers must check the exempt/request counts, not read 0 as measured.
type TrafficAttribution struct {
	Lane       int64   `json:"lane"`
	Repo       int64   `json:"repo"`
	LanePct    float64 `json:"lane_pct"`
	RepoPct    float64 `json:"repo_pct"`
	LaneExempt int64   `json:"lane_exempt"`
	RepoExempt int64   `json:"repo_exempt"`
	LaneAdjPct float64 `json:"lane_adj_pct"`
	RepoAdjPct float64 `json:"repo_adj_pct"`
}

// TrafficStats summarizes traffic.git rows for a time window, optionally
// scoped by lane/repo/entry/op. Bytes are the HTTP body bytes observed at the
// relay: BytesIn is the git client's request body, BytesOut the response body
// sent back to the client (the downstream baseline). Attribution is the
// lane/repo field completeness over the same rows.
type TrafficStats struct {
	SinceMS     int64              `json:"since_ms"`
	UntilMS     int64              `json:"until_ms,omitempty"`
	Requests    int64              `json:"requests"`
	BytesIn     int64              `json:"bytes_in"`
	BytesOut    int64              `json:"bytes_out"`
	Attribution TrafficAttribution `json:"attribution"`
	ByRepo      []TrafficBucket    `json:"by_repo"`
	ByLane      []TrafficBucket    `json:"by_lane"`
}

// TrafficQuery scopes TrafficStatsFor. A zero SinceMS is open-ended (all
// time); Limit zero defaults to 20 buckets (clamped to 100).
type TrafficQuery struct {
	SinceMS int64
	UntilMS int64
	Lane    string
	Repo    string
	Entry   string
	Op      string
	Limit   int
}

// DenialStats summarizes allow/deny decisions for dash: total counts, denial
// distribution by reason code / entry / lane / repo / ref, and recent denials.
type DenialStats struct {
	SinceMS  int64    `json:"since_ms"`
	UntilMS  int64    `json:"until_ms,omitempty"`
	Total    int64    `json:"total"`
	Allowed  int64    `json:"allowed"`
	Denied   int64    `json:"denied"`
	ByCode   []Bucket `json:"by_code"`
	ByReason []Bucket `json:"by_reason"`
	ByEntry  []Bucket `json:"by_entry"`
	ByLane   []Bucket `json:"by_lane"`
	ByRepo   []Bucket `json:"by_repo"`
	ByRef    []Bucket `json:"by_ref"`
	Recent   []Event  `json:"recent_denials"`
}

// DenialQuery scopes DenialStatsFor to a lane/repo/ref/entry and a
// [SinceMS, UntilMS] window (zero bounds are open). RecentLimit zero
// defaults to 20 (clamped to 100).
type DenialQuery struct {
	SinceMS     int64
	UntilMS     int64
	Lane        string
	Repo        string
	Ref         string
	Entry       string
	RecentLimit int
}

// EmptyTrafficStats is the fail-open empty-state payload for a missing DB:
// zero totals and non-nil empty buckets so JSON renders [] not null.
func EmptyTrafficStats(sinceMS, untilMS int64) TrafficStats {
	return TrafficStats{SinceMS: sinceMS, UntilMS: untilMS, ByRepo: []TrafficBucket{}, ByLane: []TrafficBucket{}}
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
	MissingDB   bool          `json:"missing_db,omitempty"`
	Denials     DenialStats   `json:"denials"`
	Renewals    RenewalHealth `json:"renewals"`
	GeneratedMS int64         `json:"generated_ms"`
}

func (s *Store) topBuckets(ctx context.Context, expr, where string, args []any, limit int) ([]Bucket, error) {
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	q := fmt.Sprintf(`SELECT COALESCE(NULLIF(%s,''),'(none)') AS k, COUNT(*) FROM cred_events WHERE %s GROUP BY k ORDER BY COUNT(*) DESC, k ASC LIMIT ?`, expr, where)
	rows, err := s.db.QueryContext(ctx, q, append(append([]any{}, args...), limit)...)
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
	return s.DenialStatsFor(ctx, DenialQuery{SinceMS: sinceMS, RecentLimit: recentLimit})
}

// DenialStatsFor is DenialStats scoped by lane/repo/ref/entry and an
// optional until bound. Denial buckets (by code/reason/entry/lane/repo/ref)
// only count denied rows; totals count all rows in scope/window.
func (s *Store) DenialStatsFor(ctx context.Context, q DenialQuery) (DenialStats, error) {
	if s == nil || s.db == nil {
		return DenialStats{SinceMS: q.SinceMS, UntilMS: q.UntilMS}, fmt.Errorf("%w: nil store", ErrInvalid)
	}
	if q.SinceMS > 0 && q.UntilMS > 0 && q.UntilMS < q.SinceMS {
		return DenialStats{SinceMS: q.SinceMS, UntilMS: q.UntilMS}, fmt.Errorf("%w: until_ms < since_ms", ErrInvalid)
	}
	if s.degraded != "" {
		return DenialStats{SinceMS: q.SinceMS, UntilMS: q.UntilMS}, fmt.Errorf("%w: %s", ErrDegraded, s.degraded)
	}
	sinceMS := q.SinceMS
	if sinceMS <= 0 {
		sinceMS = time.Now().Add(-24 * time.Hour).UnixMilli()
	}
	st := DenialStats{SinceMS: sinceMS, UntilMS: q.UntilMS}
	// scopeWhere/scopeArgs: time window + optional exact-match scoping.
	// Traffic byte rows are not authorization decisions; excluding them keeps
	// the denial totals identical to the pre-byte-accounting baseline.
	scopeWhere := `ts >= ? AND event <> ?`
	scopeArgs := []any{sinceMS, trafficEvent}
	if q.UntilMS > 0 {
		scopeWhere += ` AND ts <= ?`
		scopeArgs = append(scopeArgs, q.UntilMS)
	}
	for _, f := range []struct{ col, val string }{
		{"lane_id", q.Lane}, {"repo", q.Repo}, {"ref", q.Ref}, {"entry", q.Entry},
	} {
		if v := strings.TrimSpace(f.val); v != "" {
			scopeWhere += ` AND ` + f.col + ` = ?`
			scopeArgs = append(scopeArgs, v)
		}
	}
	row := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*),
		        COALESCE(SUM(CASE WHEN decision='allow' THEN 1 ELSE 0 END),0),
		        COALESCE(SUM(CASE WHEN decision='deny' OR result='denied' THEN 1 ELSE 0 END),0)
		 FROM cred_events WHERE `+scopeWhere, scopeArgs...)
	if err := row.Scan(&st.Total, &st.Allowed, &st.Denied); err != nil {
		return st, fmt.Errorf("credevents: denial totals: %w", err)
	}
	const deniedCond = `(decision='deny' OR result='denied')`
	deniedWhere := deniedCond + ` AND ` + scopeWhere
	var err error
	buckets := []struct {
		expr string
		dst  *[]Bucket
	}{
		{"code", &st.ByCode}, {"reason", &st.ByReason}, {"entry", &st.ByEntry},
		{"lane_id", &st.ByLane}, {"repo", &st.ByRepo}, {"ref", &st.ByRef},
	}
	for _, b := range buckets {
		if *b.dst, err = s.topBuckets(ctx, b.expr, deniedWhere, scopeArgs, 20); err != nil {
			return st, err
		}
	}
	recentLimit := q.RecentLimit
	if recentLimit <= 0 || recentLimit > 100 {
		recentLimit = 20
	}
	recent, err := s.QueryEvents(ctx, EventQuery{
		SinceMS: sinceMS, UntilMS: q.UntilMS, Decision: "deny",
		Lane: q.Lane, Repo: q.Repo, Ref: q.Ref, Entry: q.Entry, Limit: recentLimit,
	})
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
	codes, err := s.topBuckets(ctx, "code", `event='cap.renew' AND (decision='deny' OR result='denied') AND ts >= ?`, []any{failedSince}, 20)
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
		out.Denials = DenialStats{SinceMS: sinceMS, ByCode: []Bucket{}, ByReason: []Bucket{}, ByEntry: []Bucket{}, ByLane: []Bucket{}, ByRepo: []Bucket{}, ByRef: []Bucket{}, Recent: []Event{}}
		out.Renewals = RenewalHealth{NowMS: nowMS, WindowMS: windowMS, FailedRenewCodes: []Bucket{}}
		return out
	}
	if sinceMS <= 0 {
		sinceMS = time.Now().Add(-24 * time.Hour).UnixMilli()
	}
	d, derr := s.DenialStats(ctx, sinceMS, 20)
	if derr != nil {
		out.Degraded = derr.Error()
		d = DenialStats{SinceMS: sinceMS, ByCode: []Bucket{}, ByReason: []Bucket{}, ByEntry: []Bucket{}, ByLane: []Bucket{}, ByRepo: []Bucket{}, ByRef: []Bucket{}, Recent: []Event{}}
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

// trafficEvent is the append-only row written after every git HTTP exchange,
// including route/authorization denials. Authorization rows (use.git/deny)
// never carry bytes, so every aggregation is scoped to this event name.
const trafficEvent = "traffic.git"

func (s *Store) trafficBuckets(ctx context.Context, expr, where string, args []any, limit int) ([]TrafficBucket, error) {
	q := fmt.Sprintf(`SELECT COALESCE(NULLIF(%s,''),'(none)') AS k, COUNT(*),
	        COALESCE(SUM(bytes_in),0), COALESCE(SUM(bytes_out),0)
	 FROM cred_events WHERE %s GROUP BY k
	 ORDER BY COALESCE(SUM(bytes_out),0) DESC, k ASC LIMIT ?`, expr, where)
	rows, err := s.db.QueryContext(ctx, q, append(append([]any{}, args...), limit)...)
	if err != nil {
		return nil, fmt.Errorf("credevents: aggregate traffic %s: %w", expr, err)
	}
	defer rows.Close()
	out := make([]TrafficBucket, 0, limit)
	for rows.Next() {
		var b TrafficBucket
		if err := rows.Scan(&b.Key, &b.Requests, &b.BytesIn, &b.BytesOut); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// TrafficStatsFor rolls up git fetch/push byte accounting by repo and lane.
// Only traffic.git rows count, so allow/deny authorization rows can never
// inflate the baseline.
func (s *Store) TrafficStatsFor(ctx context.Context, q TrafficQuery) (TrafficStats, error) {
	st := TrafficStats{SinceMS: q.SinceMS, UntilMS: q.UntilMS}
	if s == nil || s.db == nil {
		return st, fmt.Errorf("%w: nil store", ErrInvalid)
	}
	if q.SinceMS > 0 && q.UntilMS > 0 && q.UntilMS < q.SinceMS {
		return st, fmt.Errorf("%w: until_ms < since_ms", ErrInvalid)
	}
	if s.degraded != "" {
		return st, fmt.Errorf("%w: %s", ErrDegraded, s.degraded)
	}
	where := `event = ? AND ts >= ?`
	args := []any{trafficEvent, q.SinceMS}
	if q.UntilMS > 0 {
		where += ` AND ts <= ?`
		args = append(args, q.UntilMS)
	}
	for _, f := range []struct{ col, val string }{
		{"lane_id", q.Lane}, {"repo", q.Repo}, {"entry", q.Entry}, {"op", q.Op},
	} {
		if v := strings.TrimSpace(f.val); v != "" {
			where += ` AND ` + f.col + ` = ?`
			args = append(args, v)
		}
	}
	if err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*), COALESCE(SUM(bytes_in),0), COALESCE(SUM(bytes_out),0),
		        COALESCE(SUM(CASE WHEN lane_id <> '' THEN 1 ELSE 0 END),0),
		        COALESCE(SUM(CASE WHEN repo <> '' THEN 1 ELSE 0 END),0),
		        COALESCE(SUM(CASE WHEN lane_id = '' AND code IN ('token-invalid','token-missing','bad-request') THEN 1 ELSE 0 END),0),
		        COALESCE(SUM(CASE WHEN repo = '' AND code = 'bad-request' THEN 1 ELSE 0 END),0)
		 FROM cred_events WHERE `+where, args...).
		Scan(&st.Requests, &st.BytesIn, &st.BytesOut,
			&st.Attribution.Lane, &st.Attribution.Repo,
			&st.Attribution.LaneExempt, &st.Attribution.RepoExempt); err != nil {
		return st, fmt.Errorf("credevents: traffic totals: %w", err)
	}
	if st.Requests > 0 {
		st.Attribution.LanePct = 100 * float64(st.Attribution.Lane) / float64(st.Requests)
		st.Attribution.RepoPct = 100 * float64(st.Attribution.Repo) / float64(st.Requests)
		if n := st.Requests - st.Attribution.LaneExempt; n > 0 {
			st.Attribution.LaneAdjPct = 100 * float64(st.Attribution.Lane) / float64(n)
		}
		if n := st.Requests - st.Attribution.RepoExempt; n > 0 {
			st.Attribution.RepoAdjPct = 100 * float64(st.Attribution.Repo) / float64(n)
		}
	}
	limit := q.Limit
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	var err error
	if st.ByRepo, err = s.trafficBuckets(ctx, "repo", where, args, limit); err != nil {
		return st, err
	}
	if st.ByLane, err = s.trafficBuckets(ctx, "lane_id", where, args, limit); err != nil {
		return st, err
	}
	return st, nil
}
