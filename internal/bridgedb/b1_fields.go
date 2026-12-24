package bridgedb

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"
)

// B1 unified fields (PLAN §1.3, taskbook-B1): schema expand + shadow
// recording only. Nothing here blocks intake, flips a flag, or enforces a
// transition — that is B2/B4. Unknown/missing stays NULL/UNKNOWN, never 0.

// UnifiedFieldsVersion is the single schema-version definition shared by
// the six B1 field lines (loop/acceptance/RCA/reuse/QAT/model-routing).
const UnifiedFieldsVersion = "b1-20261224"

// B1EventKinds is the frozen task_events kind set. stall_detected is the
// canonical name; loop_stall_detected is the same signal and is not kept.
var B1EventKinds = map[string]bool{
	"intent_registered": true, "intake_rejected": true, "rubric_rejudged": true,
	"attempt_claimed": true, "attempt_settled": true, "attempt_cancelled": true,
	"successor_proposed": true, "stall_detected": true,
	"snooze_started": true, "snooze_ended": true,
	"eval_entered": true, "eval_verdict": true, "failure_packet_issued": true,
	"audit_sampled": true, "audit_overturned": true,
	"train_entered": true, "train_ejected": true,
	"merged": true, "deployed": true, "enabled": true,
	"canary_health": true, "canary_effect": true,
	"reopened": true, "escape_attributed": true,
	"incident_sample_appended": true, "incident_reopened": true,
	"usage_recorded": true, "guardrail_override_claimed": true,
	"side_effect_requested": true, "side_effect_acked": true,
	"zombie_write_rejected": true, "successor_created": true, "circuit_open": true,
	"model_probe": true, "model_mismatch": true, "decision": true,
	// Pre-B1 kinds already written by task_tracking.go stay valid.
	"created": true, "observed": true, "claimed": true, "started": true,
	"claim_renewed": true, "claim_expired": true, "executor_demoted": true,
}

type B1EventInput struct {
	TaskID         string
	AttemptID      string
	Kind           string
	FromState      string
	ToState        string
	Handle         string
	EvidenceRefs   []string // references only, never inline logs
	ReasonCode     string
	Actor          string
	IdempotencyKey string
	PayloadJSON    string
}

// AppendB1Event appends one task_events row and returns its seq (event_id).
// Replaying the same idempotency_key returns the existing seq. An unknown
// kind is rejected and traced with a decision event, never silently eaten.
func (s *Store) AppendB1Event(ctx context.Context, in B1EventInput) (int64, error) {
	if strings.TrimSpace(in.TaskID) == "" {
		return 0, fmt.Errorf("%w: b1 event task_id required", ErrInvalid)
	}
	if !B1EventKinds[in.Kind] {
		_, _ = s.insertB1Event(ctx, B1EventInput{
			TaskID: in.TaskID, Kind: "decision", Actor: in.Actor,
			ReasonCode: "unknown_kind:" + in.Kind,
		})
		return 0, fmt.Errorf("%w: unknown task event kind %q", ErrInvalid, in.Kind)
	}
	if in.IdempotencyKey != "" {
		var seq int64
		err := s.db.QueryRowContext(ctx,
			`SELECT event_id FROM task_events WHERE idempotency_key=?`, in.IdempotencyKey).Scan(&seq)
		if err == nil {
			return seq, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return 0, err
		}
	}
	return s.insertB1Event(ctx, in)
}

func (s *Store) insertB1Event(ctx context.Context, in B1EventInput) (int64, error) {
	refs := ""
	if len(in.EvidenceRefs) > 0 {
		b, err := json.Marshal(in.EvidenceRefs)
		if err != nil {
			return 0, err
		}
		refs = string(b)
	}
	payload := strings.TrimSpace(in.PayloadJSON)
	if payload == "" {
		payload = "{}"
	}
	if len(payload) > maxTaskEventPayload || !json.Valid([]byte(payload)) {
		return 0, fmt.Errorf("%w: b1 event payload must be valid JSON <=16KiB", ErrInvalid)
	}
	res, err := s.db.ExecContext(ctx,
		`INSERT INTO task_events(task_id, attempt_id, kind, from_state, to_state, source, reason, payload_json, created_at, handle, evidence_refs_json, reason_code, actor, idempotency_key)
		 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		in.TaskID, nullStr(in.AttemptID), in.Kind, in.FromState, in.ToState,
		clipTaskText(in.Actor, 64), clipTaskText(in.ReasonCode, 1024), payload,
		time.Now().UnixMilli(), nullStr(in.Handle), nullStr(refs),
		nullStr(in.ReasonCode), nullStr(in.Actor), nullStr(in.IdempotencyKey))
	if err != nil {
		// Lost an idempotency race: return the winner's seq.
		if in.IdempotencyKey != "" {
			var seq int64
			if qerr := s.db.QueryRowContext(ctx,
				`SELECT event_id FROM task_events WHERE idempotency_key=?`, in.IdempotencyKey).Scan(&seq); qerr == nil {
				return seq, nil
			}
		}
		return 0, err
	}
	return res.LastInsertId()
}

func nullStr(v string) any {
	if v == "" {
		return nil
	}
	return v
}

// ValidateWeightSplit enforces QAT weight conservation: children may not
// sum above the parent (frozen at intake).
func ValidateWeightSplit(parent float64, children []float64) error {
	sum := 0.0
	for _, c := range children {
		if c < 0 {
			return fmt.Errorf("%w: negative weight %v", ErrInvalid, c)
		}
		sum += c
	}
	if sum > parent+1e-9 {
		return fmt.Errorf("%w: weight split %v exceeds parent %v", ErrInvalid, sum, parent)
	}
	return nil
}

type ModelRegistryRow struct {
	Provider   string `json:"provider"`
	Model      string `json:"model"`
	Role       string `json:"role"`
	State      string `json:"state"`
	PinnedBy   string `json:"pinned_by,omitempty"`
	ProbeGated bool   `json:"probe_gated,omitempty"`
	CredRef    string `json:"cred_ref,omitempty"`
	QuotaNote  string `json:"quota_note,omitempty"`
	UpdatedAt  int64  `json:"updated_at,omitempty"`
	UpdatedBy  string `json:"updated_by,omitempty"`
	Reason     string `json:"reason,omitempty"`
}

// UpsertModelRegistry writes one registry row. cred_ref may only be a
// cred:// reference — plaintext credentials are rejected at the gate.
func (s *Store) UpsertModelRegistry(ctx context.Context, r ModelRegistryRow) error {
	if r.Provider == "" || r.Model == "" {
		return fmt.Errorf("%w: model_registry provider/model required", ErrInvalid)
	}
	if r.CredRef != "" && !strings.HasPrefix(r.CredRef, "cred://") {
		return fmt.Errorf("%w: cred_ref must be a cred:// reference, never plaintext", ErrInvalid)
	}
	probe := 0
	if r.ProbeGated {
		probe = 1
	}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO model_registry(provider, model, role, state, pinned_by, probe_gated, cred_ref, quota_note, updated_at, updated_by, reason)
		 VALUES(?,?,?,?,?,?,?,?,?,?,?)
		 ON CONFLICT(provider, model) DO UPDATE SET role=excluded.role, state=excluded.state,
		   pinned_by=excluded.pinned_by, probe_gated=excluded.probe_gated, cred_ref=excluded.cred_ref,
		   quota_note=excluded.quota_note, updated_at=excluded.updated_at,
		   updated_by=excluded.updated_by, reason=excluded.reason`,
		r.Provider, r.Model, r.Role, r.State, nullStr(r.PinnedBy), probe,
		nullStr(r.CredRef), nullStr(r.QuotaNote), time.Now().UnixMilli(),
		nullStr(r.UpdatedBy), nullStr(r.Reason))
	return err
}

// SelectableModels is the read side for routing: banned rows can never be
// selected; down rows are out until a probe half-opens them (B3/B7).
func (s *Store) SelectableModels(ctx context.Context) ([]ModelRegistryRow, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT provider, model, role, state, COALESCE(pinned_by,''), COALESCE(probe_gated,0),
		        COALESCE(cred_ref,''), COALESCE(quota_note,''), COALESCE(updated_at,0),
		        COALESCE(updated_by,''), COALESCE(reason,'')
		 FROM model_registry
		 WHERE role <> 'banned' AND state IN ('active','degraded','half_open')
		 ORDER BY provider, model`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ModelRegistryRow
	for rows.Next() {
		var r ModelRegistryRow
		var probe int
		if err := rows.Scan(&r.Provider, &r.Model, &r.Role, &r.State, &r.PinnedBy,
			&probe, &r.CredRef, &r.QuotaNote, &r.UpdatedAt, &r.UpdatedBy, &r.Reason); err != nil {
			return nil, err
		}
		r.ProbeGated = probe != 0
		out = append(out, r)
	}
	return out, rows.Err()
}

// AutoEnableModel refuses to enable a user-pinned (awaiting-order) or
// banned row from automatic logic. Enabling those is a user decision.
func (s *Store) AutoEnableModel(ctx context.Context, provider, model string) error {
	var role, state, pinned string
	err := s.db.QueryRowContext(ctx,
		`SELECT role, state, COALESCE(pinned_by,'') FROM model_registry WHERE provider=? AND model=?`,
		provider, model).Scan(&role, &state, &pinned)
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("%w: model %s/%s not in registry", ErrInvalid, provider, model)
	}
	if err != nil {
		return err
	}
	if role == "banned" || state == "banned" {
		return fmt.Errorf("%w: model %s/%s is banned", ErrInvalid, provider, model)
	}
	if pinned == "user" {
		return fmt.Errorf("%w: model %s/%s is user-pinned; auto-enable refused", ErrInvalid, provider, model)
	}
	_, err = s.db.ExecContext(ctx,
		`UPDATE model_registry SET state='active', updated_at=? WHERE provider=? AND model=?`,
		time.Now().UnixMilli(), provider, model)
	return err
}

// ClassifyModelError is the single-point error taxonomy (G §3). B1 only
// classifies and counts; automatic degradation is G3/B7.
func ClassifyModelError(status int, body string) string {
	b := strings.ToLower(body)
	switch {
	case status == 410 || strings.Contains(b, "modeldeprecated") || strings.Contains(b, "model deprecated"):
		return "deprecated"
	case strings.Contains(b, "credit") || strings.Contains(b, "insufficient balance") || strings.Contains(b, "quota exceeded"):
		return "credit"
	case status == 429 || strings.Contains(b, "rate limit") || strings.Contains(b, "too many requests"):
		return "rate_limit"
	case strings.Contains(b, "cloudflare") || strings.Contains(b, "waf") || strings.Contains(b, "attention required"):
		return "waf"
	case status == 401 || status == 403 && (strings.Contains(b, "unauthorized") || strings.Contains(b, "invalid api key")):
		return "auth"
	case strings.Contains(b, "tool") && (strings.Contains(b, "not supported") || strings.Contains(b, "broken")):
		return "tool_broken"
	case status >= 500 || status == 408 || strings.Contains(b, "timeout") || strings.Contains(b, "connection reset"):
		return "transient"
	default:
		return "unknown"
	}
}

// RecordAttemptModel backfills attempt model fields from the first
// turn_end evidence; a mismatch with the routed model is traced, not hidden.
func (s *Store) RecordAttemptModel(ctx context.Context, attemptID, provider, model, firstTurnModel string) error {
	var taskID string
	err := s.db.QueryRowContext(ctx, `SELECT task_id FROM attempts WHERE attempt_id=?`, attemptID).Scan(&taskID)
	if err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx,
		`UPDATE attempts SET provider=?, model=?, first_turn_model=?, updated_at=? WHERE attempt_id=?`,
		nullStr(provider), nullStr(model), nullStr(firstTurnModel), time.Now().UnixMilli(), attemptID); err != nil {
		return err
	}
	if firstTurnModel != "" && model != "" && firstTurnModel != model {
		_, err = s.AppendB1Event(ctx, B1EventInput{
			TaskID: taskID, AttemptID: attemptID, Kind: "model_mismatch", Actor: "b1-shadow",
			ReasonCode:     "routed=" + model + " first_turn=" + firstTurnModel,
			IdempotencyKey: "model_mismatch:" + attemptID,
		})
		return err
	}
	return nil
}

type B1IntakeInput struct {
	TaskID        string
	Owner         string
	DeadlineAt    int64
	RubricRef     string
	Topology      string
	FactClass     string
	WrittenReason string
}

// B1ShadowIntake evaluates intake rules in shadow: violations are recorded
// as intake_rejected events and returned, but intake is never blocked.
func (s *Store) B1ShadowIntake(ctx context.Context, in B1IntakeInput) ([]string, error) {
	var v []string
	if in.Owner == "" {
		v = append(v, "missing_owner")
	}
	if in.DeadlineAt == 0 {
		v = append(v, "missing_deadline")
	}
	if in.RubricRef == "" {
		v = append(v, "missing_rubric")
	}
	if in.Topology == "debate" && in.WrittenReason == "" {
		v = append(v, "debate_without_written_reason")
	}
	if in.Topology == "debate" && in.FactClass == "fact" {
		v = append(v, "debate_for_fact")
	}
	if len(v) > 0 {
		if _, err := s.AppendB1Event(ctx, B1EventInput{
			TaskID: in.TaskID, Kind: "intake_rejected", Actor: "b1-shadow",
			ReasonCode: strings.Join(v, ","),
		}); err != nil {
			return v, err
		}
	}
	return v, nil
}

// ReplayTaskState folds task_events back to a state for projection
// reconciliation (shadow reader; mismatches are reported, not auto-fixed).
func (s *Store) ReplayTaskState(ctx context.Context, taskID string) (string, error) {
	var state string
	err := s.db.QueryRowContext(ctx,
		`SELECT to_state FROM task_events WHERE task_id=? AND to_state<>'' ORDER BY event_id DESC LIMIT 1`,
		taskID).Scan(&state)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return state, err
}

type B1Completeness struct {
	TotalTasks int                `json:"total_tasks"`
	FieldRates map[string]float64 `json:"field_rates"` // fraction non-NULL; <0.95 => do not report rates (QAT)
}

// B1Completeness is the denominator/completeness reader. It reports counts
// and fill rates only; token usage stays NULL until the ledger connects.
func (s *Store) B1Completeness(ctx context.Context) (B1Completeness, error) {
	fields := []string{"kind", "dedup_key", "intent_at", "weight", "task_class",
		"topology", "rubric_ref", "parent_task_id", "fingerprint", "trust_grade"}
	out := B1Completeness{FieldRates: map[string]float64{}}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks`).Scan(&out.TotalTasks); err != nil {
		return out, err
	}
	for _, f := range fields {
		var n int
		if err := s.db.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM tasks WHERE `+f+` IS NOT NULL`).Scan(&n); err != nil {
			return out, err
		}
		if out.TotalTasks > 0 {
			out.FieldRates[f] = math.Round(float64(n)/float64(out.TotalTasks)*1000) / 1000
		} else {
			out.FieldRates[f] = 0
		}
	}
	return out, nil
}
