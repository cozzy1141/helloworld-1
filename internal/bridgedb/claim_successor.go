package bridgedb

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
)

// K-B claim+successor (taskbook-B3 slim): claim CAS+fencing epoch,
// outbox merged into task_events as side_effect_requested/acked kinds
// (split into a table only when volume demands), successor structural
// generation with circuit breaker. Shadow-first: callers decide mode;
// this layer only guarantees atomicity/idempotency/fencing.

var ErrCircuitOpen = errors.New("successor circuit open")

type ClaimAttemptInput struct {
	TaskID          string
	Owner           string
	Role            string // maker|verifier|investigator, default maker
	TTL             time.Duration
	InputPacketRef  string
	InputPacketHash string
	// Assemble, if set, runs inside the claim transaction; failure rolls
	// the whole claim back to queued with zero residue.
	Assemble func() (ref, hash string, err error)
}

type ClaimAttemptResult struct {
	TaskID         string
	AttemptID      string
	AttemptNo      int
	Epoch          int64
	Token          string
	ExpiresAt      int64
	IdempotencyKey string // side_effect_requested key for dispatch relay
}

func sideEffectKey(taskID string, attemptNo int, epoch int64) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s|dispatch_intent|%d|%d", taskID, attemptNo, epoch)))
	return "se:" + hex.EncodeToString(sum[:16])
}

// ClaimTaskAttempt is the single claim entry: CAS queued->claimed with
// epoch+1, attempts row, claimed event and side_effect_requested event
// in one transaction. CAS losers get ErrConflict and write nothing.
func (s *Store) ClaimTaskAttempt(ctx context.Context, in ClaimAttemptInput) (ClaimAttemptResult, error) {
	in.TaskID = strings.TrimSpace(in.TaskID)
	in.Owner = clipTaskText(in.Owner, 128)
	if in.TaskID == "" || in.Owner == "" {
		return ClaimAttemptResult{}, fmt.Errorf("%w: task_id and owner required", ErrInvalid)
	}
	if in.Role == "" {
		in.Role = "maker"
	}
	if in.TTL <= 0 {
		in.TTL = defaultTaskClaimTTL
	}
	token, hash, err := newTaskClaimToken()
	if err != nil {
		return ClaimAttemptResult{}, err
	}
	var out ClaimAttemptResult
	var pending []shadowTransitionCheck
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		ref, pktHash := in.InputPacketRef, in.InputPacketHash
		if in.Assemble != nil {
			r, h, aerr := in.Assemble()
			if aerr != nil {
				return fmt.Errorf("%w: input packet assemble: %v", ErrInvalid, aerr)
			}
			ref, pktHash = r, h
		}
		now := s.nowMS()
		expires := now + in.TTL.Milliseconds()
		t, err := getTaskWith(ctx, tx, in.TaskID)
		if err != nil {
			return err
		}
		if t.State != TaskStateQueued {
			return fmt.Errorf("%w: task %s is %s", ErrConflict, in.TaskID, t.State)
		}
		newEpoch := t.Epoch + 1
		res, err := tx.ExecContext(ctx,
			`UPDATE tasks SET state='claimed', claim_token_hash=?, claim_owner=?, claim_expires_at=?, epoch=?, state_since=?, version=COALESCE(version,0)+1, updated_at=? WHERE task_id=? AND state='queued' AND epoch=?`,
			hash, in.Owner, expires, newEpoch, now, now, in.TaskID, t.Epoch)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return fmt.Errorf("%w: task %s claim raced", ErrConflict, in.TaskID)
		}
		queueShadowTransition(&pending, in.TaskID, TaskStateQueued, TaskStateClaimed, "claim_attempt")
		var maxNo sql.NullInt64
		if err := tx.QueryRowContext(ctx,
			`SELECT MAX(attempt_no) FROM attempts WHERE task_id=?`, in.TaskID).Scan(&maxNo); err != nil {
			return err
		}
		attemptNo := int(maxNo.Int64) + 1
		attemptID := fmt.Sprintf("%s#%d", in.TaskID, attemptNo)
		// Reuse a successor-proposed attempt row if one is waiting.
		var pendingID string
		err = tx.QueryRowContext(ctx,
			`SELECT attempt_id FROM attempts WHERE task_id=? AND outcome='successor_proposed' ORDER BY attempt_no LIMIT 1`,
			in.TaskID).Scan(&pendingID)
		if err == nil && pendingID != "" {
			attemptID = pendingID
			var no int
			if err := tx.QueryRowContext(ctx, `SELECT attempt_no FROM attempts WHERE attempt_id=?`, attemptID).Scan(&no); err != nil {
				return err
			}
			attemptNo = no
			if _, err := tx.ExecContext(ctx,
				`UPDATE attempts SET outcome=NULL, claim_epoch=?, lease_expires_at=?, input_packet_ref=?, input_packet_hash=?, updated_at=? WHERE attempt_id=?`,
				newEpoch, expires, nullStr(ref), nullStr(pktHash), now, attemptID); err != nil {
				return err
			}
		} else {
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO attempts(attempt_id, task_id, attempt_no, role, claim_epoch, lease_expires_at, input_packet_ref, input_packet_hash, created_at, updated_at)
				 VALUES(?,?,?,?,?,?,?,?,?,?)`,
				attemptID, in.TaskID, attemptNo, in.Role, newEpoch, expires, nullStr(ref), nullStr(pktHash), now, now); err != nil {
				return err
			}
		}
		key := sideEffectKey(in.TaskID, attemptNo, newEpoch)
		if err := appendKBEventTx(ctx, tx, in.TaskID, attemptID, "claimed", TaskStateQueued, TaskStateClaimed,
			"claim:"+key, taskEventPayload(map[string]any{"owner": in.Owner, "epoch": newEpoch, "attempt_no": attemptNo}), now); err != nil {
			return err
		}
		if err := appendKBEventTx(ctx, tx, in.TaskID, attemptID, "side_effect_requested", "", "",
			key, taskEventPayload(map[string]any{"kind": "dispatch_intent", "attempt_no": attemptNo, "epoch": newEpoch}), now); err != nil {
			return err
		}
		out = ClaimAttemptResult{TaskID: in.TaskID, AttemptID: attemptID, AttemptNo: attemptNo,
			Epoch: newEpoch, Token: token, ExpiresAt: expires, IdempotencyKey: key}
		return nil
	})
	if err == nil {
		s.runShadowTransitionChecks(ctx, pending)
	}
	return out, err
}

func appendKBEventTx(ctx context.Context, tx *sql.Tx, taskID, attemptID, kind, from, to, idemKey, payload string, now int64) error {
	_, err := tx.ExecContext(ctx,
		`INSERT INTO task_events(task_id, attempt_id, kind, from_state, to_state, source, payload_json, created_at, idempotency_key)
		 VALUES(?,?,?,?,?,?,?,?,?)`,
		taskID, nullStr(attemptID), kind, from, to, "kb", payload, now, nullStr(idemKey))
	return err
}

type PendingSideEffect struct {
	TaskID         string
	AttemptID      string
	IdempotencyKey string
	PayloadJSON    string
	CreatedAt      int64
}

// PendingSideEffects lists requested-but-unacked side effects. Unacked
// rows are never deleted (events are append-only); ack is a second kind.
func (s *Store) PendingSideEffects(ctx context.Context, taskID string) ([]PendingSideEffect, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT r.task_id, COALESCE(r.attempt_id,''), r.idempotency_key, r.payload_json, r.created_at
		 FROM task_events r WHERE r.kind='side_effect_requested' AND (?='' OR r.task_id=?)
		   AND NOT EXISTS (SELECT 1 FROM task_events a WHERE a.kind='side_effect_acked'
		                   AND a.idempotency_key = r.idempotency_key || ':ack')
		 ORDER BY r.event_id`, taskID, taskID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PendingSideEffect
	for rows.Next() {
		var p PendingSideEffect
		if err := rows.Scan(&p.TaskID, &p.AttemptID, &p.IdempotencyKey, &p.PayloadJSON, &p.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// AckSideEffect records the executor handle; replaying the same ack is
// idempotent (unique idempotency_key returns existing row).
func (s *Store) AckSideEffect(ctx context.Context, taskID, idemKey, handle string) error {
	_, err := s.AppendB1Event(ctx, B1EventInput{
		TaskID: taskID, Kind: "side_effect_acked", Actor: "relay",
		Handle: handle, IdempotencyKey: idemKey + ":ack",
		PayloadJSON: taskEventPayload(map[string]any{"handle": handle, "for": idemKey}),
	})
	return err
}

// WriteAttemptOutcome fences attempt writebacks by claim epoch. A zombie
// (stale epoch) write is rejected with ErrStaleEpoch and traced.
func (s *Store) WriteAttemptOutcome(ctx context.Context, taskID, attemptID string, epoch int64, outcome, evidenceRef string) error {
	now := s.nowMS()
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		t, err := getTaskWith(ctx, tx, taskID)
		if err != nil {
			return err
		}
		if epoch != t.Epoch {
			_ = appendKBEventTx(ctx, tx, taskID, attemptID, "zombie_write_rejected", "", "",
				fmt.Sprintf("zombie:%s:%d:%d", attemptID, epoch, now),
				taskEventPayload(map[string]any{"epoch": epoch, "current_epoch": t.Epoch, "outcome": outcome}), now)
			// Commit the trace, then report rejection.
			if cerr := tx.Commit(); cerr != nil {
				return cerr
			}
			return fmt.Errorf("%w: task %s epoch %d != %d", ErrStaleEpoch, taskID, epoch, t.Epoch)
		}
		res, err := tx.ExecContext(ctx,
			`UPDATE attempts SET outcome=?, evidence_refs_json=?, updated_at=? WHERE attempt_id=? AND claim_epoch=?`,
			outcome, nullStr(evidenceRef), now, attemptID, epoch)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return fmt.Errorf("%w: attempt %s epoch mismatch", ErrStaleEpoch, attemptID)
		}
		return appendKBEventTx(ctx, tx, taskID, attemptID, "attempt_settled", "", "",
			fmt.Sprintf("settled:%s:%d", attemptID, epoch),
			taskEventPayload(map[string]any{"outcome": outcome, "evidence_ref": evidenceRef}), now)
	})
}

type SuccessorInput struct {
	TaskID           string
	PrevAttemptID    string
	Epoch            int64
	DeltaDeclared    string // what changes vs the failed attempt; required
	FailurePacketRef string // required
	MaxSuccessors    int    // circuit breaker, default 3
}

type SuccessorResult struct {
	AttemptID string
	AttemptNo int
}

// CreateSuccessor structurally generates the next attempt: prev attempt
// marked superseded, task back to queued (epoch+1 fences the old owner),
// successor attempt row proposed with delta+failure packet. Age/intent
// clock is untouched. Exceeding MaxSuccessors opens the circuit.
func (s *Store) CreateSuccessor(ctx context.Context, in SuccessorInput) (SuccessorResult, error) {
	if strings.TrimSpace(in.DeltaDeclared) == "" || strings.TrimSpace(in.FailurePacketRef) == "" {
		return SuccessorResult{}, fmt.Errorf("%w: successor requires delta_declared and failure_packet_ref", ErrInvalid)
	}
	if in.MaxSuccessors <= 0 {
		in.MaxSuccessors = 3
	}
	now := s.nowMS()
	var out SuccessorResult
	var pending []shadowTransitionCheck
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		t, err := getTaskWith(ctx, tx, in.TaskID)
		if err != nil {
			return err
		}
		if in.Epoch != t.Epoch {
			return fmt.Errorf("%w: task %s epoch %d != %d", ErrStaleEpoch, in.TaskID, in.Epoch, t.Epoch)
		}
		var successors int
		if err := tx.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM task_events WHERE task_id=? AND kind='successor_created'`, in.TaskID).Scan(&successors); err != nil {
			return err
		}
		if successors >= in.MaxSuccessors {
			_ = appendKBEventTx(ctx, tx, in.TaskID, in.PrevAttemptID, "circuit_open", t.State, t.State,
				fmt.Sprintf("circuit:%s:%d", in.TaskID, successors),
				taskEventPayload(map[string]any{"successors": successors, "max": in.MaxSuccessors}), now)
			if cerr := tx.Commit(); cerr != nil {
				return cerr
			}
			return fmt.Errorf("%w: task %s successors %d >= %d", ErrCircuitOpen, in.TaskID, successors, in.MaxSuccessors)
		}
		var prevNo int
		if err := tx.QueryRowContext(ctx,
			`SELECT COALESCE(attempt_no,0) FROM attempts WHERE attempt_id=?`, in.PrevAttemptID).Scan(&prevNo); err != nil {
			return fmt.Errorf("%w: prev attempt %s", ErrInvalid, in.PrevAttemptID)
		}
		newNo := prevNo + 1
		newID := fmt.Sprintf("%s#%d", in.TaskID, newNo)
		if _, err := tx.ExecContext(ctx,
			`UPDATE attempts SET outcome='superseded', failure_packet_ref=?, updated_at=? WHERE attempt_id=?`,
			in.FailurePacketRef, now, in.PrevAttemptID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO attempts(attempt_id, task_id, attempt_no, role, prev_attempt_id, delta_declared, failure_packet_ref, outcome, created_at, updated_at)
			 VALUES(?,?,?,'maker',?,?,?,'successor_proposed',?,?)`,
			newID, in.TaskID, newNo, in.PrevAttemptID, in.DeltaDeclared, in.FailurePacketRef, now, now); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx,
			`UPDATE tasks SET state='queued', claim_token_hash='', claim_owner='', claim_expires_at=0, epoch=epoch+1, state_since=?, redrive_count=COALESCE(redrive_count,0)+1, version=COALESCE(version,0)+1, updated_at=? WHERE task_id=? AND epoch=?`,
			now, now, in.TaskID, in.Epoch)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return fmt.Errorf("%w: task %s successor raced", ErrConflict, in.TaskID)
		}
		queueShadowTransition(&pending, in.TaskID, t.State, TaskStateQueued, "successor")
		if err := appendKBEventTx(ctx, tx, in.TaskID, newID, "successor_created", t.State, TaskStateQueued,
			fmt.Sprintf("successor:%s", newID),
			taskEventPayload(map[string]any{"prev_attempt_id": in.PrevAttemptID, "delta": in.DeltaDeclared, "failure_packet_ref": in.FailurePacketRef}), now); err != nil {
			return err
		}
		out = SuccessorResult{AttemptID: newID, AttemptNo: newNo}
		return nil
	})
	if err == nil {
		s.runShadowTransitionChecks(ctx, pending)
	}
	return out, err
}
