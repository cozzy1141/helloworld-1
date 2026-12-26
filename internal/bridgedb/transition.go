package bridgedb

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

// K-A transition() single entry + done-gate L0 (IMPLEMENTATION-PLAN
// stage 1-2, taskbook-B2). TRANSITION_MODE=shadow|enforce, default
// shadow: judge + aggregate divergences, never mutate. Enforce is
// flipped by the main session only after shadow >=20 tasks, P0
// divergence=0. Illegal transitions are aggregated in
// transition_rejections (1.486M-row lesson), never row-per-rejection
// in task_events; at most one sampled event per key per window.

type TransitionMode string

const (
	TransitionShadow  TransitionMode = "shadow"
	TransitionEnforce TransitionMode = "enforce"
)

func TransitionModeFromEnv() TransitionMode {
	if os.Getenv("TRANSITION_MODE") == string(TransitionEnforce) {
		return TransitionEnforce
	}
	return TransitionShadow
}

type TransitionRequest struct {
	TaskID string
	// FromState, when set, is judged as-is instead of resolving the
	// current row state. Shadow wiring passes the pre-update state
	// because it runs after the legacy UPDATE committed, when the row
	// already holds ToState. Enforce callers leave it empty so the
	// CAS in Transition still guards on the live row.
	FromState      string
	ToState        string
	Actor          string
	EvidenceRefs   []string
	ReasonCode     string
	IdempotencyKey string
	Mode           TransitionMode // empty = env
	// AggregateOnly records a guard rejection only in the
	// transition_rejections aggregate, without the sampled
	// task_events row. Shadow wiring sets it: judging every legacy
	// transition must not inject events into the task timeline.
	AggregateOnly bool
	Fields        map[string]string
}

type TransitionResult struct {
	Allowed   bool   `json:"allowed"`
	Shadow    bool   `json:"shadow"`
	FromState string `json:"from_state"`
	ToState   string `json:"to_state"`
	Seq       int64  `json:"seq,omitempty"`
	Guard     string `json:"guard,omitempty"`
}

// Guard table: main chain + side states. Table-external = illegal.
// settled is the legacy evaluating stage name; both accepted.
var transitionGuards = map[string]map[string]bool{
	"candidate":     {"queued": true, "dead_letter": true, "cancelled": true, "superseded": true},
	"queued":        {"claimed": true, "running": true, "blocked": true, "waiting_human": true, "parked": true, "dead_letter": true, "cancelled": true, "superseded": true},
	"claimed":       {"running": true, "queued": true, "parked": true, "cancelled": true},
	"running":       {"settled": true, "evaluating": true, "queued": true, "blocked": true, "waiting_human": true, "parked": true, "dead_letter": true, "cancelled": true},
	"settled":       {"evaluating": true, "merging": true, "queued": true, "done": true, "blocked": true, "parked": true, "dead_letter": true},
	"evaluating":    {"merging": true, "queued": true, "done": true, "blocked": true, "parked": true, "dead_letter": true},
	"merging":       {"merged": true, "queued": true, "blocked": true, "parked": true},
	"merged":        {"built": true, "deployed": true, "blocked": true, "parked": true},
	"built":         {"deployed": true, "blocked": true, "parked": true},
	"deployed":      {"enabling": true, "canary": true, "blocked": true, "parked": true},
	"enabling":      {"canary": true, "deployed": true, "blocked": true},
	"canary":        {"done": true, "deployed": true, "blocked": true, "parked": true},
	"blocked":       {"queued": true, "parked": true, "dead_letter": true, "cancelled": true},
	"waiting_human": {"queued": true, "dead_letter": true, "cancelled": true},
	"parked":        {"queued": true, "dead_letter": true, "cancelled": true},
	"dead_letter":   {"queued": true, "cancelled": true},
	"done":          {},
	"cancelled":     {},
	"superseded":    {},
}

// CheckDoneGate is the L0 structural gate: zero-session, seconds.
// PASS needs L1+(L2|L3); P0 class needs L2+L3; WARN never passes;
// head must exist and differ from baseline (fake-DONE staples).
func CheckDoneGate(f map[string]string) error {
	if f["verdict"] == "WARN" {
		return fmt.Errorf("%w: done gate: WARN present, conditional pass forbidden", ErrInvalid)
	}
	if f["verdict"] != "PASS" {
		return fmt.Errorf("%w: done gate: verdict %q != PASS (UNKNOWN never passes)", ErrInvalid, f["verdict"])
	}
	layers := map[string]bool{}
	for _, l := range strings.Split(f["layers"], ",") {
		layers[strings.TrimSpace(l)] = true
	}
	if !layers["L1"] || (!layers["L2"] && !layers["L3"]) {
		return fmt.Errorf("%w: done gate: need L1+(L2|L3), got %q", ErrInvalid, f["layers"])
	}
	if f["class"] == "P0" && !(layers["L2"] && layers["L3"]) {
		return fmt.Errorf("%w: done gate: P0 needs L2+L3, got %q", ErrInvalid, f["layers"])
	}
	if f["head"] == "" || f["head"] == f["baseline"] {
		return fmt.Errorf("%w: done gate: head missing or == baseline", ErrInvalid)
	}
	return nil
}

func guardCheck(from, to string, f map[string]string) error {
	if !transitionGuards[from][to] {
		return fmt.Errorf("%w: illegal transition %s->%s", ErrInvalid, from, to)
	}
	switch to {
	case "queued":
		if from == "candidate" {
			if f["stopping_kind"] == "soft" && f["rubric_hash"] == "" {
				return fmt.Errorf("%w: intake: soft goal without rubric_hash", ErrInvalid)
			}
			if f["topology"] == "debate" && f["fact_class"] == "fact" {
				return fmt.Errorf("%w: intake: debate topology forbidden for facts", ErrInvalid)
			}
		}
		if f["same_reason_streak"] >= "2" && f["delta_declared"] == "" {
			return fmt.Errorf("%w: successor: same reason 2 rounds, third same-shape forbidden", ErrInvalid)
		}
	case "blocked":
		if f["blocked_reason"] == "" || f["unblock_condition"] == "" {
			return fmt.Errorf("%w: blocked needs blocked_reason+unblock_condition", ErrInvalid)
		}
	case "waiting_human":
		if f["decision_ref"] == "" {
			return fmt.Errorf("%w: waiting_human needs decision_ref", ErrInvalid)
		}
	case "parked":
		if f["parked_checkpoint_ref"] == "" {
			return fmt.Errorf("%w: parked needs parked_checkpoint_ref", ErrInvalid)
		}
	case "dead_letter":
		if f["dead_letter_reason"] == "" {
			return fmt.Errorf("%w: dead_letter needs dead_letter_reason", ErrInvalid)
		}
	case "merged":
		if f["tree_hash"] == "" || f["tree_hash"] != f["gate_tree_hash"] {
			return fmt.Errorf("%w: merged: tree_hash != gate tree_hash", ErrInvalid)
		}
	case "deployed":
		if from == "built" && (f["digest"] == "" || f["digest"] != f["built_digest"]) {
			return fmt.Errorf("%w: deployed: digest != built digest (tag forbidden)", ErrInvalid)
		}
	case "merging", "done":
		if from == "evaluating" || from == "settled" || to == "done" {
			if err := CheckDoneGate(f); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Store) recordRejection(ctx context.Context, taskID, from, to, actor, reason string) {
	s.recordRejectionSample(ctx, taskID, from, to, actor, reason, true)
}

func (s *Store) recordRejectionSample(ctx context.Context, taskID, from, to, actor, reason string, sample bool) {
	now := time.Now().UnixMilli()
	window := now / (60 * 60 * 1000) // 1h sample window
	_, _ = s.db.ExecContext(ctx,
		`INSERT INTO transition_rejections(task_id,from_state,to_state,reason_code,actor_class,window_bucket,count,first_at,last_at)
		 VALUES(?,?,?,?,?,?,1,?,?)
		 ON CONFLICT(task_id,from_state,to_state,reason_code,actor_class,window_bucket)
		 DO UPDATE SET count=count+1, last_at=excluded.last_at`,
		taskID, from, to, reason, actor, window, now, now)
	if !sample {
		return
	}
	// K-V per-task attribution sample: at most one row per
	// (task_id, reason_code) per 1h window bucket, regardless of
	// from/to/actor tuple, so a diverging task cannot flood
	// task_events (1.486M-row lesson) while the aggregate above stays
	// exact. The NOT EXISTS guard makes the cap one atomic statement.
	// Exit condition: retire/shrink this sample when shadow enforce
	// lands and per-task attribution is no longer needed for the
	// S1-2 >=20-sample acceptance; the aggregate remains the truth.
	// Payload aligns with the K-U collector: reason_code column +
	// payload shadow_red (true only for true divergence;
	// known_legacy is explicitly false so it never reads as a red).
	payload := map[string]any{
		"reason_code": reason,
		"from_state":  from,
		"to_state":    to,
	}
	switch reason {
	case "shadow_divergence":
		payload["shadow_red"] = true
	case "shadow_divergence_known_legacy":
		payload["shadow_red"] = false
	}
	payloadJSON, err := json.Marshal(payload)
	if err != nil {
		payloadJSON = []byte("{}")
	}
	windowStart := window * 60 * 60 * 1000
	_, _ = s.db.ExecContext(ctx,
		`INSERT INTO task_events(task_id,kind,from_state,to_state,source,reason,payload_json,created_at,reason_code,actor)
		 SELECT ?,'transition_rejected_sample',?,?,?,?,?,?,?,?
		 WHERE NOT EXISTS (
		   SELECT 1 FROM task_events
		   WHERE task_id=? AND kind='transition_rejected_sample'
		     AND reason_code=? AND created_at>=? AND created_at<?)`,
		taskID, from, to, actor, reason, string(payloadJSON), now, reason, actor,
		taskID, reason, windowStart, windowStart+60*60*1000)
}

// Transition is the single state-write entry. Shadow judges and
// aggregates without mutating; enforce applies state+event in one tx.
func (s *Store) Transition(ctx context.Context, req TransitionRequest) (TransitionResult, error) {
	mode := req.Mode
	if mode == "" {
		mode = TransitionModeFromEnv()
	}
	res := TransitionResult{Shadow: mode == TransitionShadow, ToState: req.ToState}
	if req.TaskID == "" || req.ToState == "" {
		return res, fmt.Errorf("%w: transition task_id/to_state required", ErrInvalid)
	}
	if req.IdempotencyKey != "" {
		var seq int64
		err := s.db.QueryRowContext(ctx, `SELECT event_id FROM task_events WHERE idempotency_key=?`, req.IdempotencyKey).Scan(&seq)
		if err == nil {
			res.Allowed, res.Seq = true, seq
			return res, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return res, err
		}
	}
	from := req.FromState
	if from == "" {
		// Kernel state lives in B1 phase; tasks.state is the legacy
		// projection (CHECK-constrained), phase wins when set.
		if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(NULLIF(phase,''),state,'') FROM tasks WHERE task_id=?`, req.TaskID).Scan(&from); err != nil {
			return res, err
		}
	}
	res.FromState = from
	if err := guardCheck(from, req.ToState, req.Fields); err != nil {
		res.Guard = err.Error()
		s.recordRejectionSample(ctx, req.TaskID, from, req.ToState, req.Actor, req.ReasonCode, !req.AggregateOnly)
		if mode == TransitionShadow {
			return res, nil
		}
		return res, err
	}
	res.Allowed = true
	if mode == TransitionShadow {
		return res, nil
	}
	now := time.Now().UnixMilli()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return res, err
	}
	defer tx.Rollback()
	r, err := tx.ExecContext(ctx,
		`UPDATE tasks SET phase=?, state=?, state_since=?, version=COALESCE(version,0)+1, updated_at=? WHERE task_id=? AND COALESCE(NULLIF(phase,''),state,'')=?`,
		req.ToState, projectState(req.ToState), now, now, req.TaskID, from)
	if err != nil {
		return res, err
	}
	if n, _ := r.RowsAffected(); n != 1 {
		return res, fmt.Errorf("%w: transition CAS lost %s %s->%s", ErrInvalid, req.TaskID, from, req.ToState)
	}
	er, err := tx.ExecContext(ctx,
		`INSERT INTO task_events(task_id,kind,from_state,to_state,source,reason,payload_json,created_at,reason_code,actor,idempotency_key)
		 VALUES(?,'decision',?,?,?,?, '{}',?,?,?,?)`,
		req.TaskID, from, req.ToState, req.Actor, "transition:"+from+"->"+req.ToState,
		now, req.ReasonCode, req.Actor, nullStr(req.IdempotencyKey))
	if err != nil {
		return res, err
	}
	res.Seq, _ = er.LastInsertId()
	return res, tx.Commit()
}

func projectState(kernel string) string {
	switch kernel {
	case "candidate", "blocked", "waiting_human", "parked", "dead_letter":
		return "queued"
	case "evaluating", "merging":
		return "settled"
	case "built":
		return "merged"
	case "enabling":
		return "deployed"
	case "superseded":
		return "cancelled"
	default:
		return kernel
	}
}

// TransitionBatchCancel is always rejected: pool collapse parks,
// never batch-cancels (taskbook-B2 guard 18).
func (s *Store) TransitionBatchCancel(ctx context.Context, taskIDs []string, actor string) error {
	for _, id := range taskIDs {
		var from string
		_ = s.db.QueryRowContext(ctx, `SELECT COALESCE(state,'') FROM tasks WHERE task_id=?`, id).Scan(&from)
		s.recordRejection(ctx, id, from, "cancelled", actor, "batch_cancel_forbidden")
	}
	return fmt.Errorf("%w: batch cancel forbidden; park with checkpoint instead", ErrInvalid)
}
