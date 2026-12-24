package taskshadow

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// Ledger is the observation side of the shadow: an isolated SQLite file with
// an append-only observation journal, an append-only retraction journal and
// exit receipts.  It never contains or writes the authority tables.
type Ledger struct {
	db     *sql.DB
	path   string
	closed bool
}

const ledgerSchema = `
CREATE TABLE IF NOT EXISTS task_observations (
	observation_id INTEGER PRIMARY KEY AUTOINCREMENT,
	task_id TEXT NOT NULL,
	state TEXT,
	attempts INTEGER,
	epoch INTEGER,
	observed_at INTEGER NOT NULL,
	writer TEXT NOT NULL,
	source TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_task_observations_task ON task_observations(task_id, observation_id);
CREATE TRIGGER IF NOT EXISTS task_observations_no_update BEFORE UPDATE ON task_observations
BEGIN SELECT RAISE(ABORT, 'task_observations is append-only'); END;
CREATE TRIGGER IF NOT EXISTS task_observations_no_delete BEFORE DELETE ON task_observations
BEGIN SELECT RAISE(ABORT, 'task_observations is append-only'); END;

CREATE TABLE IF NOT EXISTS task_observation_retractions (
	retraction_id INTEGER PRIMARY KEY AUTOINCREMENT,
	observation_id INTEGER NOT NULL UNIQUE,
	reason TEXT NOT NULL,
	retracted_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS task_observation_retractions_no_update BEFORE UPDATE ON task_observation_retractions
BEGIN SELECT RAISE(ABORT, 'task_observation_retractions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS task_observation_retractions_no_delete BEFORE DELETE ON task_observation_retractions
BEGIN SELECT RAISE(ABORT, 'task_observation_retractions is append-only'); END;

CREATE VIEW IF NOT EXISTS task_observation_latest AS
SELECT o.* FROM task_observations o
WHERE o.observation_id = (
		SELECT MAX(o2.observation_id) FROM task_observations o2 WHERE o2.task_id = o.task_id
	)
	AND NOT EXISTS (
		SELECT 1 FROM task_observation_retractions r WHERE r.observation_id = o.observation_id
	);

CREATE TABLE IF NOT EXISTS shadow_receipts (
	receipt_id INTEGER PRIMARY KEY AUTOINCREMENT,
	decided_at INTEGER NOT NULL,
	owner TEXT NOT NULL,
	cutover_at INTEGER NOT NULL,
	delete_at INTEGER NOT NULL,
	can_exit INTEGER NOT NULL,
	reason TEXT NOT NULL,
	plan_records INTEGER NOT NULL,
	db_records INTEGER NOT NULL,
	match INTEGER NOT NULL,
	only_in_plan INTEGER NOT NULL,
	only_in_db INTEGER NOT NULL,
	state_mismatch INTEGER NOT NULL,
	stale INTEGER NOT NULL,
	unknown INTEGER NOT NULL,
	authority_digest TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS shadow_receipts_no_update BEFORE UPDATE ON shadow_receipts
BEGIN SELECT RAISE(ABORT, 'shadow_receipts is append-only'); END;
CREATE TRIGGER IF NOT EXISTS shadow_receipts_no_delete BEFORE DELETE ON shadow_receipts
BEGIN SELECT RAISE(ABORT, 'shadow_receipts is append-only'); END;

CREATE TABLE IF NOT EXISTS shadow_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`

// OpenLedger opens (or creates) the shadow ledger.  The path must be an
// absolute file below os.TempDir(): a shadow is temporary by contract and is
// never allowed to live beside production state.
func OpenLedger(path string) (*Ledger, error) {
	abs, err := validateShadowPath(path)
	if err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", ledgerDSN(abs))
	if err != nil {
		return nil, fmt.Errorf("taskshadow: open shadow db: %w", err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.ExecContext(context.Background(), ledgerSchema); err != nil {
		db.Close()
		return nil, fmt.Errorf("taskshadow: init shadow schema: %w", err)
	}
	// The ledger holds task ids/states; keep it owner-only.
	_ = os.Chmod(abs, 0o600)
	return &Ledger{db: db, path: abs}, nil
}

// ResolveShadowPath validates a shadow path without creating anything.
func ResolveShadowPath(path string) (string, error) { return validateShadowPath(path) }

func validateShadowPath(path string) (string, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", errors.New("taskshadow: shadow path is required")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", fmt.Errorf("taskshadow: resolve shadow path: %w", err)
	}
	tmp, err := filepath.Abs(os.TempDir())
	if err != nil {
		return "", fmt.Errorf("taskshadow: resolve temp dir: %w", err)
	}
	if abs == tmp || !strings.HasPrefix(abs, tmp+string(filepath.Separator)) {
		return "", fmt.Errorf("taskshadow: shadow path %q must be below the session temp dir %q", abs, tmp)
	}
	return abs, nil
}

func ledgerDSN(path string) string {
	q := url.Values{}
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "synchronous(NORMAL)")
	q.Add("_pragma", "foreign_keys(1)")
	q.Set("_txlock", "immediate")
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(path), RawQuery: q.Encode()}
	return u.String()
}

func (l *Ledger) Path() string { return l.path }

func (l *Ledger) Close() error {
	if l == nil || l.closed || l.db == nil {
		return nil
	}
	l.closed = true
	return l.db.Close()
}

// Authority is the read-only authority projection used as the PLAN side.
type Authority struct {
	Records        []Record          `json:"records"`
	AttemptsSource string            `json:"attempts_source"`
	Digest         string            `json:"digest"`
	UpdatedAt      map[string]int64  `json:"updated_at"`
	States         map[string]string `json:"states"`
}

// ReadAuthority projects a real bridge tasks table.  attempts is read from a
// dedicated column when one exists; otherwise it is the declared epoch
// projection (each successful claim advances epoch).  A missing source stays
// UNKNOWN, never zero.
func ReadAuthority(ctx context.Context, db *sql.DB) (Authority, error) {
	if db == nil {
		return Authority{}, errors.New("taskshadow: authority db is nil")
	}
	cols, err := tableColumns(ctx, db, "tasks")
	if err != nil {
		return Authority{}, err
	}
	if !cols["task_id"] || !cols["state"] {
		return Authority{}, errors.New("taskshadow: authority table tasks lacks task_id/state")
	}
	attemptsExpr, attemptsSource := "NULL", "missing"
	switch {
	case cols["attempts"]:
		attemptsExpr, attemptsSource = "attempts", "column"
	case cols["epoch"]:
		attemptsExpr, attemptsSource = "epoch", "epoch_projection"
	}
	epochExpr := "NULL"
	if cols["epoch"] {
		epochExpr = "epoch"
	}
	updatedExpr := "0"
	if cols["updated_at"] {
		updatedExpr = "updated_at"
	}
	q := fmt.Sprintf(`SELECT task_id, state, %s, %s, %s FROM tasks
		WHERE task_id IS NOT NULL AND task_id <> '' ORDER BY task_id`, attemptsExpr, epochExpr, updatedExpr)
	rows, err := db.QueryContext(ctx, q)
	if err != nil {
		return Authority{}, fmt.Errorf("taskshadow: read authority: %w", err)
	}
	defer rows.Close()
	auth := Authority{
		AttemptsSource: attemptsSource,
		UpdatedAt:      map[string]int64{},
		States:         map[string]string{},
		Records:        []Record{},
	}
	var lines []string
	for rows.Next() {
		var id, state string
		var attempts, epoch, updated sql.NullInt64
		if err := rows.Scan(&id, &state, &attempts, &epoch, &updated); err != nil {
			return Authority{}, fmt.Errorf("taskshadow: scan authority: %w", err)
		}
		rec := Record{TaskID: id, State: state}
		if attempts.Valid {
			v := attempts.Int64
			rec.Attempts = &v
		}
		if epoch.Valid {
			v := epoch.Int64
			rec.Epoch = &v
		}
		if updated.Valid {
			v := updated.Int64
			rec.UpdatedAt = &v
			auth.UpdatedAt[id] = v
		}
		auth.States[id] = state
		auth.Records = append(auth.Records, rec)
		lines = append(lines, fmt.Sprintf("%s|%s|%s|%s|%s", id, state, intPtrString(rec.Attempts), intPtrString(rec.Epoch), intPtrString(rec.UpdatedAt)))
	}
	if err := rows.Err(); err != nil {
		return Authority{}, err
	}
	sort.Strings(lines)
	sum := sha256.Sum256([]byte(strings.Join(lines, "\n")))
	auth.Digest = hex.EncodeToString(sum[:])
	return auth, nil
}

func intPtrString(v *int64) string {
	if v == nil {
		return "NULL"
	}
	return fmt.Sprintf("%d", *v)
}

func tableColumns(ctx context.Context, db *sql.DB, table string) (map[string]bool, error) {
	rows, err := db.QueryContext(ctx, fmt.Sprintf("PRAGMA table_info(%q)", table))
	if err != nil {
		return nil, fmt.Errorf("taskshadow: table_info %s: %w", table, err)
	}
	defer rows.Close()
	cols := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			return nil, err
		}
		cols[name] = true
	}
	return cols, rows.Err()
}

// WriteOptions describe one observation write.
type WriteOptions struct {
	Writer string
	Source string
	At     time.Time
}

// WriteResult is what one write appended.
type WriteResult struct {
	Written int `json:"written"`
}

// WriteObservations appends observations.  It is all-or-nothing and never
// updates an existing row (the journal is append-only).
func (l *Ledger) WriteObservations(ctx context.Context, recs []Record, opt WriteOptions) (WriteResult, error) {
	tx, err := l.db.BeginTx(ctx, nil)
	if err != nil {
		return WriteResult{}, err
	}
	defer tx.Rollback()
	n, err := writeObservationsTx(ctx, tx, recs, opt)
	if err != nil {
		return WriteResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return WriteResult{}, err
	}
	return WriteResult{Written: n}, nil
}

func writeObservationsTx(ctx context.Context, tx *sql.Tx, recs []Record, opt WriteOptions) (int, error) {
	writer := strings.TrimSpace(opt.Writer)
	if writer == "" {
		return 0, errors.New("taskshadow: writer name is required")
	}
	at := opt.At.UnixMilli()
	if opt.At.IsZero() {
		at = time.Now().UnixMilli()
	}
	n := 0
	for _, rec := range recs {
		id := strings.TrimSpace(rec.TaskID)
		if id == "" {
			return 0, errors.New("taskshadow: observation task_id is required")
		}
		observed := at
		if rec.ObservedAt != nil {
			observed = *rec.ObservedAt
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO task_observations(task_id,state,attempts,epoch,observed_at,writer,source)
			VALUES(?,?,?,?,?,?,?)`, id, nullString(rec.State), nullInt(rec.Attempts), nullInt(rec.Epoch), observed, writer, opt.Source); err != nil {
			return 0, fmt.Errorf("taskshadow: append observation %s: %w", id, err)
		}
		n++
	}
	return n, nil
}

func nullString(s string) any {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	return s
}

func nullInt(v *int64) any {
	if v == nil {
		return nil
	}
	return *v
}

// LatestObservations reads the current observation side (latest, unretracted).
func (l *Ledger) LatestObservations(ctx context.Context) ([]Record, error) {
	rows, err := l.db.QueryContext(ctx, `SELECT task_id,state,attempts,epoch,observed_at
		FROM task_observation_latest ORDER BY task_id`)
	if err != nil {
		return nil, fmt.Errorf("taskshadow: read observations: %w", err)
	}
	defer rows.Close()
	recs := []Record{}
	for rows.Next() {
		var id string
		var state sql.NullString
		var attempts, epoch, observed sql.NullInt64
		if err := rows.Scan(&id, &state, &attempts, &epoch, &observed); err != nil {
			return nil, err
		}
		rec := Record{TaskID: id, State: state.String}
		if attempts.Valid {
			v := attempts.Int64
			rec.Attempts = &v
		}
		if epoch.Valid {
			v := epoch.Int64
			rec.Epoch = &v
		}
		if observed.Valid {
			v := observed.Int64
			rec.ObservedAt = &v
		}
		recs = append(recs, rec)
	}
	return recs, rows.Err()
}

// ObservationCounts reports raw and current rows so a test can prove that a
// retraction hides a row without deleting history.
func (l *Ledger) ObservationCounts(ctx context.Context) (raw, latest, retracted int, err error) {
	err = l.db.QueryRowContext(ctx, `SELECT
		(SELECT COUNT(*) FROM task_observations),
		(SELECT COUNT(*) FROM task_observation_latest),
		(SELECT COUNT(*) FROM task_observation_retractions)`).Scan(&raw, &latest, &retracted)
	return
}

// ReconcileOptions control the repair of the observation side.  Reconcile
// only ever appends observations/retractions; it never touches the authority.
type ReconcileOptions struct {
	WriteOptions
	RetractOrphans bool
	Reason         string
}

// ReconcileResult counts what reconcile did.
type ReconcileResult struct {
	Missing     int      `json:"missing"`
	Repaired    int      `json:"repaired"`
	Stale       int      `json:"stale"`
	Unchanged   int      `json:"unchanged"`
	Orphans     []string `json:"orphans,omitempty"`
	Retracted   []string `json:"retracted,omitempty"`
	Written     int      `json:"written"`
	Retractions int      `json:"retractions"`
}

// Reconcile brings the observation side into agreement with the authority
// projection.  Orphan observations are listed and, only when explicitly
// requested, retracted (never deleted).
func (l *Ledger) Reconcile(ctx context.Context, auth []Record, opt ReconcileOptions) (ReconcileResult, error) {
	latest, err := l.LatestObservations(ctx)
	if err != nil {
		return ReconcileResult{}, err
	}
	obsByID := map[string]Record{}
	for _, r := range latest {
		obsByID[r.TaskID] = r
	}
	authIDs := map[string]bool{}
	var toWrite []Record
	var res ReconcileResult
	for _, a := range auth {
		authIDs[a.TaskID] = true
		o, ok := obsByID[a.TaskID]
		switch {
		case !ok:
			res.Missing++
			toWrite = append(toWrite, a)
		case o.State != a.State || !ptrEq(o.Attempts, a.Attempts) || !ptrEq(o.Epoch, a.Epoch):
			res.Repaired++
			toWrite = append(toWrite, a)
		case o.ObservedAt != nil && a.UpdatedAt != nil && *o.ObservedAt < *a.UpdatedAt:
			res.Stale++
			toWrite = append(toWrite, a)
		default:
			res.Unchanged++
		}
	}
	for id := range obsByID {
		if !authIDs[id] {
			res.Orphans = append(res.Orphans, id)
		}
	}
	sort.Strings(res.Orphans)
	tx, err := l.db.BeginTx(ctx, nil)
	if err != nil {
		return ReconcileResult{}, err
	}
	defer tx.Rollback()
	if len(toWrite) > 0 {
		wopt := opt.WriteOptions
		if wopt.Source == "" {
			wopt.Source = "reconcile"
		}
		n, err := writeObservationsTx(ctx, tx, toWrite, wopt)
		if err != nil {
			return ReconcileResult{}, err
		}
		res.Written = n
	}
	if opt.RetractOrphans {
		at := opt.At
		if at.IsZero() {
			at = time.Now()
		}
		for _, id := range res.Orphans {
			if _, err := tx.ExecContext(ctx, `INSERT INTO task_observation_retractions(observation_id,reason,retracted_at)
				SELECT observation_id,?,? FROM task_observation_latest WHERE task_id=?`,
				firstNonEmpty(opt.Reason, "orphan_observation"), at.UnixMilli(), id); err != nil {
				return ReconcileResult{}, fmt.Errorf("taskshadow: retract orphan %s: %w", id, err)
			}
			res.Retracted = append(res.Retracted, id)
			res.Retractions++
		}
	}
	if err := tx.Commit(); err != nil {
		return ReconcileResult{}, err
	}
	return res, nil
}

func ptrEq(a, b *int64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// Plan provenance of one shadow diff. PlanSourcePlanFile means the diff's
// left side came from an external PLAN/JSON export (true reconciliation);
// PlanSourceAuthoritySelf means the left side was the authority projection
// itself (self-diff), which must never satisfy the exit gate.
const (
	PlanSourcePlanFile      = "plan_file"
	PlanSourceAuthoritySelf = "authority_self"
	// PlanSourceAuthoritySelfBlocker is the EvaluateExit ExtraBlock entry
	// that keeps a self-diff from ever reporting can_exit=true.
	PlanSourceAuthoritySelfBlocker = "PLAN_SOURCE_AUTHORITY_SELF"
)

// PlanSource records where the diff's left (PLAN) side came from.
type PlanSource struct {
	Source string `json:"plan_source"`
	Path   string `json:"plan_path,omitempty"`
	Digest string `json:"plan_digest,omitempty"`
}

// Receipt is one recorded exit decision (append-only).
type Receipt struct {
	ReceiptID       int64  `json:"receipt_id"`
	DecidedAt       int64  `json:"decided_at"`
	Owner           string `json:"owner"`
	CutoverAt       int64  `json:"cutover_at"`
	DeleteAt        int64  `json:"delete_at"`
	CanExit         bool   `json:"can_exit"`
	Reason          string `json:"reason"`
	PlanRecords     int    `json:"plan_records"`
	DBRecords       int    `json:"db_records"`
	Match           int    `json:"match"`
	OnlyInPlan      int    `json:"only_in_plan"`
	OnlyInDB        int    `json:"only_in_db"`
	StateMismatch   int    `json:"state_mismatch"`
	Stale           int    `json:"stale"`
	Unknown         int    `json:"unknown"`
	AuthorityDigest string `json:"authority_digest"`
	// Plan provenance, stored in shadow_meta under receipt:<id>:plan_*
	// (additive; no receipt-table schema change). Empty on receipts
	// recorded before provenance existed.
	PlanSource string `json:"plan_source,omitempty"`
	PlanPath   string `json:"plan_path,omitempty"`
	PlanDigest string `json:"plan_digest,omitempty"`
}

// RecordReceipt appends one exit decision.  Blocked decisions are recorded
// too: the audit trail must show why shadow could not exit.
func (l *Ledger) RecordReceipt(ctx context.Context, rep Report, dec ExitDecision, authorityDigest string) (int64, error) {
	return l.RecordReceiptWithPlan(ctx, rep, dec, authorityDigest, PlanSource{})
}

// RecordReceiptWithPlan additionally pins the PLAN side's provenance
// (source/path/digest) to the receipt in shadow_meta, in the same
// transaction, so the audit trail proves whether the diff was a true
// PLAN-vs-DB reconciliation or an authority self-diff.
func (l *Ledger) RecordReceiptWithPlan(ctx context.Context, rep Report, dec ExitDecision, authorityDigest string, plan PlanSource) (int64, error) {
	tx, err := l.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `INSERT INTO shadow_receipts(
		decided_at,owner,cutover_at,delete_at,can_exit,reason,
		plan_records,db_records,match,only_in_plan,only_in_db,state_mismatch,stale,unknown,authority_digest)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		dec.DecidedAt, dec.Owner, dec.CutoverAt, dec.DeleteAt, boolInt(dec.CanExit), dec.Reason,
		rep.PlanRecords, rep.DBRecords, rep.Match, rep.OnlyInPlan, rep.OnlyInDB, rep.StateMismatch, rep.Stale, rep.Unknown, authorityDigest)
	if err != nil {
		return 0, fmt.Errorf("taskshadow: record exit receipt: %w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return 0, err
	}
	for k, v := range map[string]string{
		"plan_source": strings.TrimSpace(plan.Source),
		"plan_path":   strings.TrimSpace(plan.Path),
		"plan_digest": strings.TrimSpace(plan.Digest),
	} {
		if v == "" {
			continue
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO shadow_meta(key,value) VALUES(?,?)`,
			fmt.Sprintf("receipt:%d:%s", id, k), v); err != nil {
			return 0, fmt.Errorf("taskshadow: record receipt plan provenance: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return id, nil
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// LatestReceipt returns the newest exit decision, if any.
func (l *Ledger) LatestReceipt(ctx context.Context) (Receipt, bool, error) {
	var r Receipt
	var canExit int
	err := l.db.QueryRowContext(ctx, `SELECT receipt_id,decided_at,owner,cutover_at,delete_at,can_exit,reason,
		plan_records,db_records,match,only_in_plan,only_in_db,state_mismatch,stale,unknown,authority_digest
		FROM shadow_receipts ORDER BY receipt_id DESC LIMIT 1`).Scan(
		&r.ReceiptID, &r.DecidedAt, &r.Owner, &r.CutoverAt, &r.DeleteAt, &canExit, &r.Reason,
		&r.PlanRecords, &r.DBRecords, &r.Match, &r.OnlyInPlan, &r.OnlyInDB, &r.StateMismatch, &r.Stale, &r.Unknown, &r.AuthorityDigest)
	if errors.Is(err, sql.ErrNoRows) {
		return Receipt{}, false, nil
	}
	if err != nil {
		return Receipt{}, false, err
	}
	r.CanExit = canExit == 1
	rows, err := l.db.QueryContext(ctx, `SELECT key,value FROM shadow_meta WHERE key LIKE ?`,
		fmt.Sprintf("receipt:%d:plan_%%", r.ReceiptID))
	if err != nil {
		return Receipt{}, false, err
	}
	defer rows.Close()
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return Receipt{}, false, err
		}
		switch {
		case strings.HasSuffix(k, ":plan_source"):
			r.PlanSource = v
		case strings.HasSuffix(k, ":plan_path"):
			r.PlanPath = v
		case strings.HasSuffix(k, ":plan_digest"):
			r.PlanDigest = v
		}
	}
	return r, true, rows.Err()
}

// PlanMeta is the declared lifetime of one shadow surface.
type PlanMeta struct {
	Owner     string `json:"owner"`
	CreatedAt int64  `json:"created_at"`
	CutoverAt int64  `json:"cutover_at"`
	DeleteAt  int64  `json:"delete_at"`
}

// InitPlan declares (once) the owner and the cutover/delete dates.  It refuses
// any date outside the 24h window and refuses to silently extend an existing
// plan: a new lifetime needs a new ledger.
func (l *Ledger) InitPlan(ctx context.Context, owner string, cutover, deleteAt, now time.Time) (PlanMeta, error) {
	owner = strings.TrimSpace(owner)
	if owner == "" {
		return PlanMeta{}, errors.New("taskshadow: owner is required")
	}
	if now.IsZero() || cutover.IsZero() || deleteAt.IsZero() {
		return PlanMeta{}, errors.New("taskshadow: now, cutover and delete dates are required")
	}
	if !cutover.After(now) || cutover.Sub(now) > ShadowMaxWindow {
		return PlanMeta{}, fmt.Errorf("taskshadow: cutover %s is outside (now, now+%s]", cutover.UTC().Format(time.RFC3339), ShadowMaxWindow)
	}
	if !deleteAt.After(now) || deleteAt.Sub(now) > ShadowMaxWindow {
		return PlanMeta{}, fmt.Errorf("taskshadow: delete %s is outside (now, now+%s]", deleteAt.UTC().Format(time.RFC3339), ShadowMaxWindow)
	}
	if deleteAt.Before(cutover) {
		return PlanMeta{}, errors.New("taskshadow: delete date is before cutover date")
	}
	want := PlanMeta{Owner: owner, CreatedAt: now.UnixMilli(), CutoverAt: cutover.UnixMilli(), DeleteAt: deleteAt.UnixMilli()}
	if have, ok, err := l.Plan(ctx); err != nil {
		return PlanMeta{}, err
	} else if ok {
		if have.Owner != want.Owner || have.CutoverAt != want.CutoverAt || have.DeleteAt != want.DeleteAt {
			return PlanMeta{}, fmt.Errorf("taskshadow: plan already declared (%+v); refusing to change it to %+v", have, want)
		}
		return have, nil
	}
	tx, err := l.db.BeginTx(ctx, nil)
	if err != nil {
		return PlanMeta{}, err
	}
	defer tx.Rollback()
	for k, v := range map[string]string{
		"owner": owner, "created_at": fmt.Sprint(want.CreatedAt),
		"cutover_at": fmt.Sprint(want.CutoverAt), "delete_at": fmt.Sprint(want.DeleteAt),
	} {
		if _, err := tx.ExecContext(ctx, `INSERT INTO shadow_meta(key,value) VALUES(?,?)`, k, v); err != nil {
			return PlanMeta{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return PlanMeta{}, err
	}
	return want, nil
}

// Plan reads the declared lifetime.
func (l *Ledger) Plan(ctx context.Context) (PlanMeta, bool, error) {
	rows, err := l.db.QueryContext(ctx, `SELECT key,value FROM shadow_meta`)
	if err != nil {
		return PlanMeta{}, false, err
	}
	defer rows.Close()
	vals := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return PlanMeta{}, false, err
		}
		vals[k] = v
	}
	if err := rows.Err(); err != nil {
		return PlanMeta{}, false, err
	}
	if vals["owner"] == "" {
		return PlanMeta{}, false, nil
	}
	var meta PlanMeta
	meta.Owner = vals["owner"]
	for _, p := range []struct {
		key string
		dst *int64
	}{{"created_at", &meta.CreatedAt}, {"cutover_at", &meta.CutoverAt}, {"delete_at", &meta.DeleteAt}} {
		if _, err := fmt.Sscan(vals[p.key], p.dst); err != nil {
			return PlanMeta{}, false, fmt.Errorf("taskshadow: bad meta %s=%q: %w", p.key, vals[p.key], err)
		}
	}
	return meta, true, nil
}

// PurgeDue removes the whole shadow ledger once its declared delete date has
// passed and the latest exit receipt allowed the exit.  An expired shadow
// without a clean exit is an error, never a silent delete.
func (l *Ledger) PurgeDue(ctx context.Context, now time.Time) (bool, error) {
	rec, ok, err := l.LatestReceipt(ctx)
	if err != nil {
		return false, err
	}
	if !ok {
		return false, errors.New("taskshadow: purge refused: no exit receipt")
	}
	if !rec.CanExit {
		return false, fmt.Errorf("taskshadow: purge refused: latest exit receipt is blocked (%s)", rec.Reason)
	}
	if now.UnixMilli() < rec.DeleteAt {
		return false, nil
	}
	if err := l.Close(); err != nil {
		return false, err
	}
	for _, p := range []string{l.path, l.path + "-wal", l.path + "-shm"} {
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			return false, fmt.Errorf("taskshadow: purge %s: %w", p, err)
		}
	}
	return true, nil
}
