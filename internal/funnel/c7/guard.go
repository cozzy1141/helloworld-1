// Package c7 is the Go port of the C7 state guard reference
// implementation (funnel128 14/c7-state-guard/guard.py + schema.sql):
// fake-done made unrepresentable. The DB schema is the enforcement;
// this package is the only sanctioned writer API. It adds what SQLite
// cannot: hash chains, audit hash fill-once, reject logging, metrics,
// and the legacy fake-done cleanup planner.
//
// Generic over kind in {session_task, funnel_row, generic},
// profile in {delivery, generic}, layer in {task, construction,
// environment}. A session settlement, a funnel stage advance, and a
// generic task completion all go through the same Transition and the
// same evidence rules. Tables carry the c7_ prefix (see schema.sql).
//
// Shadow-first: wiring this package changes no behaviour until a
// caller routes state writes through it; enforce is a caller decision.
package c7

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

//go:embed schema.sql
var Schema string

var ErrNotFound = errors.New("c7: item not found")

type Guard struct {
	db *sql.DB
	// Now is injectable for tests; must be monotonic enough that a
	// reopen evidence row sorts after done_at (string compare).
	Now func() time.Time
}

func New(db *sql.DB) *Guard {
	return &Guard{db: db, Now: func() time.Time { return time.Now().UTC() }}
}

func (g *Guard) Migrate(ctx context.Context) error {
	if _, err := g.db.ExecContext(ctx, `PRAGMA foreign_keys=ON`); err != nil {
		return err
	}
	_, err := g.db.ExecContext(ctx, Schema)
	return err
}

// now formats like Python datetime.now(timezone.utc).isoformat(
// timespec="microseconds"): 2026-12-27T03:14:48.123456+00:00
func (g *Guard) now() string {
	return g.Now().UTC().Format("2006-01-02T15:04:05.000000+00:00")
}

func hash(parts ...string) string {
	h := sha256.Sum256([]byte(strings.Join(parts, "\x1f")))
	return hex.EncodeToString(h[:])
}

func newID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

// canonicalJSON replicates Python json.dumps(payload, sort_keys=True)
// (", "/": " separators, ensure_ascii) so evidence row hashes match
// the reference implementation byte for byte.
func canonicalJSON(v any) string {
	var sb strings.Builder
	writeJSON(&sb, v)
	return sb.String()
}

func writeJSON(sb *strings.Builder, v any) {
	switch t := v.(type) {
	case nil:
		sb.WriteString("null")
	case bool:
		sb.WriteString(strconv.FormatBool(t))
	case string:
		writeJSONString(sb, t)
	case int:
		sb.WriteString(strconv.Itoa(t))
	case int64:
		sb.WriteString(strconv.FormatInt(t, 10))
	case float64:
		if t == float64(int64(t)) {
			sb.WriteString(strconv.FormatInt(int64(t), 10) + ".0")
		} else {
			sb.WriteString(strconv.FormatFloat(t, 'g', -1, 64))
		}
	case []any:
		sb.WriteByte('[')
		for i, e := range t {
			if i > 0 {
				sb.WriteString(", ")
			}
			writeJSON(sb, e)
		}
		sb.WriteByte(']')
	case []string:
		sb.WriteByte('[')
		for i, e := range t {
			if i > 0 {
				sb.WriteString(", ")
			}
			writeJSONString(sb, e)
		}
		sb.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		sb.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				sb.WriteString(", ")
			}
			writeJSONString(sb, k)
			sb.WriteString(": ")
			writeJSON(sb, t[k])
		}
		sb.WriteByte('}')
	default:
		b, _ := json.Marshal(t)
		sb.Write(b)
	}
}

func writeJSONString(sb *strings.Builder, s string) {
	sb.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '"':
			sb.WriteString(`\"`)
		case r == '\\':
			sb.WriteString(`\\`)
		case r == '\n':
			sb.WriteString(`\n`)
		case r == '\r':
			sb.WriteString(`\r`)
		case r == '\t':
			sb.WriteString(`\t`)
		case r < 0x20:
			fmt.Fprintf(sb, `\u%04x`, r)
		case r < 0x7f:
			sb.WriteRune(r)
		default: // ensure_ascii, with surrogate pairs above BMP
			if r > 0xffff {
				r1, r2 := utf16.EncodeRune(r)
				fmt.Fprintf(sb, `\u%04x\u%04x`, r1, r2)
			} else {
				fmt.Fprintf(sb, `\u%04x`, r)
			}
		}
	}
	sb.WriteByte('"')
}

// tx runs fn in one BEGIN IMMEDIATE transaction on a pinned conn, so
// the guarded write and its audit hash sealing commit atomically.
func (g *Guard) tx(ctx context.Context, fn func(c *sql.Conn) error) error {
	c, err := g.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer c.Close()
	if _, err := c.ExecContext(ctx, `PRAGMA foreign_keys=ON`); err != nil {
		return err
	}
	if _, err := c.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		return err
	}
	if err := fn(c); err != nil {
		_, _ = c.ExecContext(ctx, `ROLLBACK`)
		return err
	}
	_, err = c.ExecContext(ctx, `COMMIT`)
	return err
}

// sealAudit chains audit rows the triggers just wrote (fill-once).
func sealAudit(ctx context.Context, c *sql.Conn) error {
	rows, err := c.QueryContext(ctx,
		`SELECT seq,item_id,event,from_state,to_state,detail_json,created_at
		 FROM c7_audit_log WHERE row_hash IS NULL ORDER BY seq`)
	if err != nil {
		return err
	}
	type auditRow struct {
		seq                     int64
		item, event, detail, at string
		from, to                sql.NullString
	}
	var pending []auditRow
	for rows.Next() {
		var r auditRow
		if err := rows.Scan(&r.seq, &r.item, &r.event, &r.from, &r.to,
			&r.detail, &r.at); err != nil {
			rows.Close()
			return err
		}
		pending = append(pending, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	if len(pending) == 0 {
		return nil
	}
	prev := "GENESIS"
	var last sql.NullString
	err = c.QueryRowContext(ctx,
		`SELECT row_hash FROM c7_audit_log WHERE row_hash IS NOT NULL
		 ORDER BY seq DESC LIMIT 1`).Scan(&last)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if last.Valid {
		prev = last.String
	}
	for _, r := range pending {
		h := hash(prev, r.item, r.event, r.from.String, r.to.String,
			r.detail, r.at)
		if _, err := c.ExecContext(ctx,
			`UPDATE c7_audit_log SET prev_hash=?, row_hash=? WHERE seq=?`,
			prev, h, r.seq); err != nil {
			return err
		}
		prev = h
	}
	return nil
}

type Item struct {
	ID, Kind, Profile, Layer, Title string
	Owner, Executor                 string // empty = NULL
	Priority                        string // empty = P1
	FlagName                        string
}

func nullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func (g *Guard) CreateItem(ctx context.Context, it Item) (string, error) {
	if it.Priority == "" {
		it.Priority = "P1"
	}
	ts := g.now()
	err := g.tx(ctx, func(c *sql.Conn) error {
		if _, err := c.ExecContext(ctx,
			`INSERT INTO c7_work_item(id,kind,profile,layer,title,state,owner,
			   executor,priority,flag_name,created_at,updated_at)
			 VALUES (?,?,?,?,?,'ready',?,?,?,?,?,?)`,
			it.ID, it.Kind, it.Profile, it.Layer, it.Title,
			nullStr(it.Owner), nullStr(it.Executor), it.Priority,
			nullStr(it.FlagName), ts, ts); err != nil {
			return err
		}
		return sealAudit(ctx, c)
	})
	return it.ID, err
}

type Evidence struct {
	ItemID, Kind, Source, Actor, ActorRole string
	Verdict, Level, SHA, Digest            string // empty = NULL
	Payload                                map[string]any
	Signature, KeyID                       string
	ObservedAt                             string // empty = now
}

func (g *Guard) AddEvidence(ctx context.Context, ev Evidence) (string, error) {
	if ev.Payload == nil {
		ev.Payload = map[string]any{}
	}
	eid := newID()
	obs := ev.ObservedAt
	if obs == "" {
		obs = g.now()
	}
	body := canonicalJSON(ev.Payload)
	err := g.tx(ctx, func(c *sql.Conn) error {
		prev := "GENESIS"
		var last sql.NullString
		err := c.QueryRowContext(ctx,
			`SELECT row_hash FROM c7_evidence WHERE item_id=?
			 ORDER BY created_at DESC, rowid DESC LIMIT 1`,
			ev.ItemID).Scan(&last)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if last.Valid {
			prev = last.String
		}
		rowHash := hash(prev, eid, ev.ItemID, ev.Kind, ev.Verdict, ev.Level,
			ev.SHA, ev.Digest, ev.Source, ev.Actor, obs, body)
		if _, err := c.ExecContext(ctx,
			`INSERT INTO c7_evidence(id,item_id,kind,verdict,level,sha,digest,
			   source,actor,actor_role,observed_at,payload_json,prev_hash,
			   row_hash,signature,key_id,created_at)
			 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			eid, ev.ItemID, ev.Kind, nullStr(ev.Verdict), nullStr(ev.Level),
			nullStr(ev.SHA), nullStr(ev.Digest), ev.Source, ev.Actor,
			ev.ActorRole, obs, body, prev, rowHash,
			nullStr(ev.Signature), nullStr(ev.KeyID), g.now()); err != nil {
			return err
		}
		return sealAudit(ctx, c)
	})
	if err != nil {
		return "", err
	}
	return eid, nil
}

// TransitionFields are set in the same UPDATE so CHECKs and triggers
// judge the complete new row atomically. Nil = leave unchanged;
// Ptr("") writes NULL.
type TransitionFields struct {
	Owner, Executor, Deadline, BlockerReason *string
	HeadSHA, Digest, VerdictEvidenceID       *string
}

func Ptr(s string) *string { return &s }

// Transition moves state. A rejected move is logged to
// c7_transition_reject in a separate transaction and the DB error is
// returned unwrapped-in-spirit (wrapped with %w context only via
// RejectError, whose Error() is the DB reason).
type RejectError struct{ Reason string }

func (e *RejectError) Error() string { return e.Reason }

func (g *Guard) Transition(ctx context.Context, itemID, toState, actor string,
	f TransitionFields) error {
	var fromState string
	var reopenCount int64
	err := g.db.QueryRowContext(ctx,
		`SELECT state, reopen_count FROM c7_work_item WHERE id=?`,
		itemID).Scan(&fromState, &reopenCount)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	type set struct {
		col string
		val any
	}
	sets := []set{{"state", toState}, {"updated_at", g.now()}}
	add := func(col string, p *string) {
		if p != nil {
			sets = append(sets, set{col, nullStr(*p)})
		}
	}
	add("owner", f.Owner)
	add("executor", f.Executor)
	add("deadline", f.Deadline)
	add("blocker_reason", f.BlockerReason)
	add("head_sha", f.HeadSHA)
	add("digest", f.Digest)
	add("verdict_evidence_id", f.VerdictEvidenceID)
	if toState == "done" {
		sets = append(sets, set{"done_at", g.now()})
	}
	if fromState == "done" && toState == "ready" { // reopen
		sets = append(sets,
			set{"done_at", nil},
			set{"verdict_evidence_id", nil},
			set{"reopen_count", reopenCount + 1})
	}
	cols := make([]string, len(sets))
	args := make([]any, 0, len(sets)+1)
	for i, s := range sets {
		cols[i] = s.col + "=?"
		args = append(args, s.val)
	}
	args = append(args, itemID)
	sqlText := "UPDATE c7_work_item SET " + strings.Join(cols, ", ") +
		" WHERE id=?"
	err = g.tx(ctx, func(c *sql.Conn) error {
		if _, err := c.ExecContext(ctx, sqlText, args...); err != nil {
			return err
		}
		return sealAudit(ctx, c)
	})
	if err != nil {
		// Separate transaction: a trigger cannot both abort and persist.
		_, _ = g.db.ExecContext(ctx,
			`INSERT INTO c7_transition_reject(item_id,from_state,to_state,
			   actor,reason,created_at) VALUES (?,?,?,?,?,?)`,
			itemID, fromState, toState, actor, err.Error(), g.now())
		return &RejectError{Reason: err.Error()}
	}
	return nil
}

// VerifyChains re-derives both hash chains; ruler first, UNKNOWN is
// never filled with 0 (unhashed audit rows are reported, not skipped).
func (g *Guard) VerifyChains(ctx context.Context) ([]string, error) {
	problems := []string{}
	rows, err := g.db.QueryContext(ctx,
		`SELECT seq,item_id,event,from_state,to_state,detail_json,
		        prev_hash,row_hash,created_at FROM c7_audit_log ORDER BY seq`)
	if err != nil {
		return nil, err
	}
	prev := "GENESIS"
	for rows.Next() {
		var seq int64
		var item, event, detail, at string
		var from, to, prevHash, rowHash sql.NullString
		if err := rows.Scan(&seq, &item, &event, &from, &to, &detail,
			&prevHash, &rowHash, &at); err != nil {
			rows.Close()
			return nil, err
		}
		if !rowHash.Valid {
			problems = append(problems,
				fmt.Sprintf("audit seq=%d unhashed (bypass/tamper)", seq))
			continue
		}
		expect := hash(prev, item, event, from.String, to.String, detail, at)
		if expect != rowHash.String || prevHash.String != prev {
			problems = append(problems,
				fmt.Sprintf("audit seq=%d chain break", seq))
		}
		prev = rowHash.String
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	items, err := g.db.QueryContext(ctx,
		`SELECT DISTINCT item_id FROM c7_evidence`)
	if err != nil {
		return nil, err
	}
	var ids []string
	for items.Next() {
		var id string
		if err := items.Scan(&id); err != nil {
			items.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	items.Close()
	if err := items.Err(); err != nil {
		return nil, err
	}
	for _, id := range ids {
		erows, err := g.db.QueryContext(ctx,
			`SELECT id,item_id,kind,verdict,level,sha,digest,source,actor,
			        observed_at,payload_json,prev_hash,row_hash
			 FROM c7_evidence WHERE item_id=? ORDER BY created_at, rowid`, id)
		if err != nil {
			return nil, err
		}
		prev = "GENESIS"
		for erows.Next() {
			var eid, item, kind, source, actor, obs, payload, ph, rh string
			var verdict, level, sha, digest sql.NullString
			if err := erows.Scan(&eid, &item, &kind, &verdict, &level,
				&sha, &digest, &source, &actor, &obs, &payload, &ph,
				&rh); err != nil {
				erows.Close()
				return nil, err
			}
			expect := hash(prev, eid, item, kind, verdict.String,
				level.String, sha.String, digest.String, source, actor,
				obs, payload)
			if expect != rh || ph != prev {
				problems = append(problems,
					fmt.Sprintf("evidence %s chain break", eid[:8]))
			}
			prev = rh
		}
		if err := erows.Err(); err != nil {
			erows.Close()
			return nil, err
		}
		erows.Close()
	}
	return problems, nil
}

type StageCount struct {
	Profile, Layer, State string
	N                     int64
}

type Metrics struct {
	Items, Done, FakeDone, Blocked, BlockedUnnamed int64
	Reopens, Rejects, AuditUnhashed, VerdictPass   int64
	StageCounts                                    []StageCount
	FakeDoneRate                                   *float64 // nil when done=0
	ChainProblems                                  []string
}

func (g *Guard) Metrics(ctx context.Context) (*Metrics, error) {
	m := &Metrics{}
	err := g.db.QueryRowContext(ctx, `SELECT * FROM c7_v_metrics`).Scan(
		&m.Items, &m.Done, &m.FakeDone, &m.Blocked, &m.BlockedUnnamed,
		&m.Reopens, &m.Rejects, &m.AuditUnhashed, &m.VerdictPass)
	if err != nil {
		return nil, err
	}
	rows, err := g.db.QueryContext(ctx,
		`SELECT * FROM c7_v_stage_counts ORDER BY profile, layer, state`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var sc StageCount
		if err := rows.Scan(&sc.Profile, &sc.Layer, &sc.State, &sc.N); err != nil {
			return nil, err
		}
		m.StageCounts = append(m.StageCounts, sc)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if m.Done > 0 {
		rate := float64(m.FakeDone) / float64(m.Done)
		m.FakeDoneRate = &rate
	}
	m.ChainProblems, err = g.VerifyChains(ctx)
	return m, err
}

type LegacyRow struct {
	ID, State, Owner, Deadline, HeadSHA, Digest, VerdictEvidenceID string
	RawJSON                                                        string
}

func (g *Guard) ImportLegacy(ctx context.Context, rows []LegacyRow) error {
	return g.tx(ctx, func(c *sql.Conn) error {
		for _, r := range rows {
			raw := r.RawJSON
			if raw == "" {
				raw = canonicalJSON(map[string]any{
					"id": r.ID, "state": r.State})
			}
			if _, err := c.ExecContext(ctx,
				`INSERT INTO c7_legacy_item VALUES (?,?,?,?,?,?,?,?)`,
				nullStr(r.ID), nullStr(r.State), nullStr(r.Owner),
				nullStr(r.Deadline), nullStr(r.HeadSHA), nullStr(r.Digest),
				nullStr(r.VerdictEvidenceID), raw); err != nil {
				return err
			}
		}
		return nil
	})
}

type PlanRow struct {
	ID, State, Violation, Action string
}

// CleanupPlan is ordered and history-preserving: nothing is deleted
// or rewritten; violating legacy rows re-enter as fresh guarded items.
func (g *Guard) CleanupPlan(ctx context.Context) ([]PlanRow, error) {
	rows, err := g.db.QueryContext(ctx,
		`SELECT id, state, violation FROM c7_v_legacy_violations`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var plan []PlanRow
	for rows.Next() {
		var p PlanRow
		var id, state sql.NullString
		if err := rows.Scan(&id, &state, &p.Violation); err != nil {
			return nil, err
		}
		p.ID, p.State = id.String, state.String
		switch p.Violation {
		case "ok":
			p.Action = "import as-is via evidence backfill, then guard"
		case "blocked_unnamed_or_no_deadline":
			p.Action = "assign named owner + deadline, else return to ready"
		default:
			p.Action = "reopen: new guarded item in ready + reopen evidence " +
				"citing legacy row; legacy row kept read-only"
		}
		plan = append(plan, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	order := map[string]int{
		"fake_done_no_verdict": 1, "succeeded_no_digest": 2,
		"merged_no_head_sha": 3, "blocked_unnamed_or_no_deadline": 4,
		"ok": 5,
	}
	sort.SliceStable(plan, func(i, j int) bool {
		if order[plan[i].Violation] != order[plan[j].Violation] {
			return order[plan[i].Violation] < order[plan[j].Violation]
		}
		return plan[i].ID < plan[j].ID
	})
	return plan, nil
}
