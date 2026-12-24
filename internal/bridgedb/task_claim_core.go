package bridgedb

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// TaskClaimMode is the rollout stage of the S2 claim core. off is the default
// and writes nothing; shadow records would-claim decisions only; claim runs the
// existing task claim CAS. The mode string is also the flag value, so a deploy
// can turn one stage on without a schema change.
type TaskClaimMode string

const (
	TaskClaimModeOff    TaskClaimMode = "off"
	TaskClaimModeShadow TaskClaimMode = "shadow"
	TaskClaimModeClaim  TaskClaimMode = "claim"
)

// NormalizeTaskClaimMode rejects unknown stages instead of falling back to a
// more permissive one.
func NormalizeTaskClaimMode(raw string) (TaskClaimMode, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "off", "0", "false":
		return TaskClaimModeOff, nil
	case "shadow":
		return TaskClaimModeShadow, nil
	case "claim", "on", "1", "true":
		return TaskClaimModeClaim, nil
	default:
		return "", fmt.Errorf("%w: unknown task claim mode %q (want off|shadow|claim)", ErrInvalid, raw)
	}
}

// TaskClaimOptions controls one claim-core round. Limit is a plain row cap:
// 0 means unlimited and there is no MB/slot estimate. DedupKey makes a round
// idempotent: a retry with the same key replays the committed round instead of
// claiming again.
type TaskClaimOptions struct {
	Mode         TaskClaimMode
	Limit        int
	Owner        string
	TTL          time.Duration
	DedupKey     string
	ShadowLedger string
}

// TaskClaimDecision is one task's outcome in a round. ClaimToken is the
// plaintext fence returned to the winner only; it is never persisted
// (json:"-") and a replay cannot recover it.
type TaskClaimDecision struct {
	TaskID         string `json:"task_id"`
	Rank           int    `json:"rank,omitempty"`
	State          string `json:"state,omitempty"`
	Epoch          int64  `json:"epoch,omitempty"`
	Claimed        bool   `json:"claimed"`
	Owner          string `json:"owner,omitempty"`
	ExpiresAt      int64  `json:"expires_at,omitempty"`
	ClaimTokenHash string `json:"claim_token_hash,omitempty"`
	ClaimToken     string `json:"-"`
	Reason         string `json:"reason,omitempty"`
}

// TaskClaimRound is the durable decision record of one claim-core round.
// Claimed counts only claims made by this call; a replayed round reports zero
// and Replayed=true.
type TaskClaimRound struct {
	Mode      string              `json:"mode"`
	DedupKey  string              `json:"dedup_key,omitempty"`
	Replayed  bool                `json:"replayed,omitempty"`
	Claimed   int                 `json:"claimed"`
	Skipped   int                 `json:"skipped,omitempty"`
	Decisions []TaskClaimDecision `json:"decisions,omitempty"`
}

func taskClaimDedupeKey(key string) string { return "task-claim:" + key }

func (o *TaskClaimOptions) normalize() (TaskClaimMode, error) {
	mode, err := NormalizeTaskClaimMode(string(o.Mode))
	if err != nil {
		return "", err
	}
	if o.Limit < 0 {
		return "", fmt.Errorf("%w: task claim limit must be >= 0", ErrInvalid)
	}
	if o.TTL <= 0 {
		o.TTL = defaultTaskClaimTTL
	}
	o.Owner = clipTaskText(o.Owner, 128)
	o.DedupKey = strings.TrimSpace(o.DedupKey)
	if len(o.DedupKey) > 256 {
		return "", fmt.Errorf("%w: task claim dedup_key exceeds 256 bytes", ErrInvalid)
	}
	return mode, nil
}

type taskQueryCtx interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

func listTaskClaimCandidates(ctx context.Context, q taskQueryCtx, limit int) ([]Task, error) {
	sqlText := `SELECT ` + taskSelectExpr + ` FROM tasks
		WHERE state=? AND executor_role=?
		ORDER BY created_at ASC, task_id ASC`
	args := []any{TaskStateQueued, TaskExecutorAuthority}
	if limit > 0 {
		sqlText += ` LIMIT ?`
		args = append(args, limit)
	}
	rows, err := q.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Task
	for rows.Next() {
		t, err := scanTaskRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

type taskClaimShadowEntry struct {
	TS        int64             `json:"ts_ms"`
	Mode      string            `json:"mode"`
	DedupKey  string            `json:"dedup_key,omitempty"`
	Decision  TaskClaimDecision `json:"decision"`
	CutoverAt string            `json:"cutover_condition,omitempty"`
}

func appendTaskClaimShadow(path string, entries []taskClaimShadowEntry) error {
	if strings.TrimSpace(path) == "" || len(entries) == 0 {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("bridgedb: create claim shadow dir: %w", err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return fmt.Errorf("bridgedb: open claim shadow ledger: %w", err)
	}
	defer f.Close()
	enc := json.NewEncoder(f)
	for _, e := range entries {
		if err := enc.Encode(e); err != nil {
			return fmt.Errorf("bridgedb: append claim shadow ledger: %w", err)
		}
	}
	return nil
}

// AdmitTaskClaims is the S2 claim core: pick queued authority tasks, then
// either record a shadow decision or claim them through the same CAS used by
// ClaimTask. It adds no scoring, model choice or slot watermark. A non-empty
// DedupKey is recorded in the existing events dedupe ledger, so concurrent
// callers with the same key admit at most one round.
func (s *Store) AdmitTaskClaims(ctx context.Context, opts TaskClaimOptions) (TaskClaimRound, error) {
	mode, err := opts.normalize()
	res := TaskClaimRound{Mode: string(mode), DedupKey: opts.DedupKey}
	if err != nil {
		return res, err
	}
	if mode == TaskClaimModeOff {
		return res, nil
	}
	if opts.Owner == "" {
		opts.Owner = s.instanceID
	}
	if mode == TaskClaimModeShadow {
		cands, err := listTaskClaimCandidates(ctx, s.db, opts.Limit)
		if err != nil {
			return res, err
		}
		now := s.nowMS()
		entries := make([]taskClaimShadowEntry, 0, len(cands))
		for i, t := range cands {
			d := TaskClaimDecision{
				TaskID: t.TaskID, Rank: i + 1, State: t.State, Epoch: t.Epoch + 1,
				Owner: opts.Owner, Reason: "would_claim",
			}
			res.Decisions = append(res.Decisions, d)
			entries = append(entries, taskClaimShadowEntry{
				TS: now, Mode: string(mode), DedupKey: opts.DedupKey, Decision: d,
				CutoverAt: "claim mode after 7 shadow days with zero divergence",
			})
		}
		if err := appendTaskClaimShadow(opts.ShadowLedger, entries); err != nil {
			return res, err
		}
		return res, nil
	}

	var pending []shadowTransitionCheck
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		if opts.DedupKey != "" {
			var payload string
			err := tx.QueryRowContext(ctx, `SELECT payload_json FROM events WHERE dedupe_key=?`, taskClaimDedupeKey(opts.DedupKey)).Scan(&payload)
			if err == nil {
				var prev TaskClaimRound
				if err := json.Unmarshal([]byte(payload), &prev); err != nil {
					return fmt.Errorf("bridgedb: decode claim round %q: %w", opts.DedupKey, err)
				}
				prev.Mode = string(mode)
				prev.DedupKey = opts.DedupKey
				prev.Replayed = true
				prev.Claimed = 0
				for i := range prev.Decisions {
					// A replay grants nothing: never expose a claimed decision or
					// the original plaintext fence, or a naive dispatcher could
					// double-dispatch on the replayed record.
					prev.Decisions[i].Claimed = false
					prev.Decisions[i].ClaimToken = ""
					prev.Decisions[i].Reason = "replayed"
				}
				res = prev
				return nil
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		cands, err := listTaskClaimCandidates(ctx, tx, opts.Limit)
		if err != nil {
			return err
		}
		for i, t := range cands {
			token, hash, err := newTaskClaimToken()
			if err != nil {
				return err
			}
			c, err := s.claimTaskTx(ctx, tx, t.TaskID, opts.Owner, opts.TTL, token, hash, &pending)
			if errors.Is(err, ErrConflict) {
				res.Skipped++
				res.Decisions = append(res.Decisions, TaskClaimDecision{
					TaskID: t.TaskID, Rank: i + 1, State: t.State, Epoch: t.Epoch, Reason: "raced",
				})
				continue
			}
			if err != nil {
				return err
			}
			res.Claimed++
			res.Decisions = append(res.Decisions, TaskClaimDecision{
				TaskID: c.TaskID, Rank: i + 1, State: TaskStateClaimed, Epoch: c.Epoch,
				Claimed: true, Owner: c.Owner, ExpiresAt: c.ExpiresAt,
				ClaimTokenHash: c.TokenHash, ClaimToken: c.Token,
			})
		}
		if opts.DedupKey == "" {
			return nil
		}
		payload, err := json.Marshal(res)
		if err != nil {
			return err
		}
		now := s.nowMS()
		_, err = tx.ExecContext(ctx,
			`INSERT INTO events(event_id,occurred_at,received_at,source,instance_id,level,kind,message,payload_json,dedupe_key)
			 VALUES(?,?,?,?,?,?,?,?,?,?)`,
			newUUID(), now, now, s.opts.Source, s.instanceID, "info", "task_claim_round",
			"task claim round "+opts.DedupKey, string(payload), taskClaimDedupeKey(opts.DedupKey))
		if err != nil {
			return fmt.Errorf("bridgedb: record claim round: %w", err)
		}
		return nil
	})
	if err == nil {
		s.runShadowTransitionChecks(ctx, pending)
	}
	return res, err
}

// TaskClaimAckPolicy is the pure policy for acknowledging a granted claim.
// AckTimeout is the window after ClaimedAtMS in which the claimant must
// acknowledge; P0Priority is the queue priority used once the claim is
// overdue. The policy performs no I/O and never mutates a task.
type TaskClaimAckPolicy struct {
	AckTimeout time.Duration
	P0Priority int
}

// TaskClaimAckState is one claim observation. Timestamps are epoch
// milliseconds and zero means unset. ClaimedAtMS is when the fence was
// granted, AckedAtMS is when the claimant first acknowledged it,
// AckDeadlineMS optionally overrides ClaimedAtMS+AckTimeout, ClaimExpiresAt is
// the lease expiry and SLADeadlineAt is the task's SLA deadline. Priority is
// the current queue priority; the decision never lowers it.
type TaskClaimAckState struct {
	State          string
	NowMS          int64
	ClaimedAtMS    int64
	AckedAtMS      int64
	AckDeadlineMS  int64
	ClaimExpiresAt int64
	SLADeadlineAt  int64
	Priority       int
}

// TaskClaimAckAction is the only outcome of the pure ack decision.
type TaskClaimAckAction string

const (
	// TaskClaimAckWait means keep the claim as-is; nothing is overdue.
	TaskClaimAckWait TaskClaimAckAction = "wait"
	// TaskClaimAckEscalateP0 means raise the priority to the P0 policy value.
	TaskClaimAckEscalateP0 TaskClaimAckAction = "escalate_p0"
	// TaskClaimAckHoldP0 means the claim is overdue but already at P0 or above.
	TaskClaimAckHoldP0 TaskClaimAckAction = "hold_p0"
	// TaskClaimAckInvalid means the observation was refused before any decision.
	TaskClaimAckInvalid TaskClaimAckAction = "invalid"
)

// TaskClaimAckDecision is a side-effect-free verdict. ReleaseClaim is set only
// when the lease has expired; Escalated is true only on the transition into P0,
// so replaying the same observation is idempotent.
type TaskClaimAckDecision struct {
	Action        TaskClaimAckAction `json:"action"`
	Reason        string             `json:"reason"`
	Priority      int                `json:"priority"`
	Escalated     bool               `json:"escalated"`
	ReleaseClaim  bool               `json:"release_claim"`
	AckDeadlineMS int64              `json:"ack_deadline_ms,omitempty"`
	AgeMS         int64              `json:"age_ms,omitempty"`
}

func taskClaimAckTerminal(state string) bool {
	switch state {
	case TaskStateSettled, TaskStateMerged, TaskStateDeployed, TaskStateCanary, TaskStateDone,
		"completed", "failed", "cancelled":
		return true
	}
	return false
}

// DecideTaskClaimAck is the claim machine's ack/deadline/timeout core. It is a
// pure function: the same observation always yields the same decision, and the
// caller remains responsible for persisting any priority or release change.
//
// Precedence is lease expiry, missing ack at the ack deadline, late ack, SLA
// deadline, then normal waiting. An expired lease is always released and is
// escalated once; a claim already at or above P0 holds instead of escalating
// again. Invalid observations (for example an ack before the claim) are
// refused rather than guessed at.
func DecideTaskClaimAck(s TaskClaimAckState, p TaskClaimAckPolicy) TaskClaimAckDecision {
	invalid := func(reason string) TaskClaimAckDecision {
		return TaskClaimAckDecision{Action: TaskClaimAckInvalid, Reason: reason, Priority: s.Priority}
	}
	switch {
	case p.AckTimeout < 0:
		return invalid("invalid_ack_timeout")
	case p.P0Priority < 0:
		return invalid("invalid_p0_priority")
	case s.Priority < 0:
		return invalid("invalid_priority")
	case s.NowMS < 0:
		return invalid("invalid_now")
	case s.ClaimedAtMS < 0:
		return invalid("invalid_claimed_at")
	case s.AckedAtMS < 0:
		return invalid("invalid_acked_at")
	case s.AckDeadlineMS < 0:
		return invalid("invalid_ack_deadline")
	case s.ClaimExpiresAt < 0:
		return invalid("invalid_claim_expires")
	case s.SLADeadlineAt < 0:
		return invalid("invalid_sla_deadline")
	case s.ClaimedAtMS > s.NowMS:
		return invalid("invalid_claimed_at")
	case s.AckedAtMS > s.NowMS:
		return invalid("invalid_acked_at")
	case s.AckedAtMS > 0 && s.ClaimedAtMS == 0:
		return invalid("invalid_acked_at")
	case s.AckedAtMS > 0 && s.AckedAtMS < s.ClaimedAtMS:
		return invalid("invalid_acked_at")
	case s.ClaimExpiresAt > 0 && s.ClaimedAtMS > 0 && s.ClaimExpiresAt < s.ClaimedAtMS:
		return invalid("invalid_claim_expires")
	case s.AckDeadlineMS > 0 && s.ClaimedAtMS > 0 && s.AckDeadlineMS < s.ClaimedAtMS:
		return invalid("invalid_ack_deadline")
	}
	if taskClaimAckTerminal(s.State) {
		return TaskClaimAckDecision{Action: TaskClaimAckWait, Reason: "terminal", Priority: s.Priority}
	}
	if s.ClaimedAtMS == 0 {
		if s.State == TaskStateClaimed || s.State == TaskStateRunning {
			return invalid("invalid_claimed_at")
		}
		return TaskClaimAckDecision{Action: TaskClaimAckWait, Reason: "no_claim", Priority: s.Priority}
	}
	ackDeadline := s.AckDeadlineMS
	if ackDeadline == 0 {
		ackDeadline = s.ClaimedAtMS + p.AckTimeout.Milliseconds()
	}
	age := int64(0)
	if s.NowMS >= s.ClaimedAtMS {
		age = s.NowMS - s.ClaimedAtMS
	}
	wait := func(reason string) TaskClaimAckDecision {
		return TaskClaimAckDecision{Action: TaskClaimAckWait, Reason: reason, Priority: s.Priority,
			AckDeadlineMS: ackDeadline, AgeMS: age}
	}
	escalate := func(reason string, release bool) TaskClaimAckDecision {
		d := TaskClaimAckDecision{Reason: reason, Priority: s.Priority, ReleaseClaim: release,
			AckDeadlineMS: ackDeadline, AgeMS: age}
		if s.Priority >= p.P0Priority {
			d.Action = TaskClaimAckHoldP0
			return d
		}
		d.Action = TaskClaimAckEscalateP0
		d.Priority = p.P0Priority
		d.Escalated = true
		return d
	}
	switch {
	case s.ClaimExpiresAt > 0 && s.NowMS >= s.ClaimExpiresAt && s.AckedAtMS > 0:
		return escalate("claim_expired_after_ack", true)
	case s.ClaimExpiresAt > 0 && s.NowMS >= s.ClaimExpiresAt:
		return escalate("claim_expired_without_ack", true)
	case s.AckedAtMS == 0 && s.NowMS >= ackDeadline:
		return escalate("ack_deadline_exceeded", false)
	case s.AckedAtMS > ackDeadline:
		return escalate("late_ack", false)
	case s.SLADeadlineAt > 0 && s.NowMS >= s.SLADeadlineAt:
		return escalate("sla_deadline_exceeded", false)
	case s.AckedAtMS > 0:
		return wait("acked")
	default:
		return wait("awaiting_ack")
	}
}
