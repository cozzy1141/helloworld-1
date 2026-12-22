package bridgedb

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// sqlPlaceholders returns "?,?,?" for an IN clause. Callers must only pass a
// positive count; an empty IN list is a SQL syntax error by design.
func sqlPlaceholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

func workdirFilter(column string, dirs []string) (string, []any) {
	if len(dirs) == 0 {
		return "", nil
	}
	args := make([]any, 0, len(dirs))
	for _, d := range dirs {
		args = append(args, d)
	}
	return ` AND ` + column + ` IN (` + sqlPlaceholders(len(dirs)) + `)`, args
}

// ListClaimableLaneTickets is the read-only view used by the shadow scheduler.
// It applies exactly the same eligibility rules as ClaimLaneIn, so a shadow
// "would claim" cannot diverge from what a real claim would select.
func (s *Store) ListClaimableLaneTickets(ctx context.Context, limit int, workingDirs []string) ([]LaneTicket, error) {
	if s.preAuthoritySchema {
		return nil, nil
	}
	now := s.nowMS()
	where, args := workdirFilter("working_dir", workingDirs)
	q := `SELECT ` + s.laneTicketReadCols() + ` FROM lane_queue
	 WHERE authority=? AND state='queued' AND epoch<9223372036854775807
	 AND (not_before_at=0 OR not_before_at<=?) AND (expires_at=0 OR expires_at>?)` + where + `
	 ORDER BY priority DESC, enqueued_at ASC, ticket_id ASC`
	args = append([]any{LaneAuthorityNative, now, now}, args...)
	if limit > 0 {
		q += ` LIMIT ?`
		args = append(args, limit)
	}
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("bridgedb: list claimable lane tickets: %w", err)
	}
	defer rows.Close()
	var out []LaneTicket
	for rows.Next() {
		t, err := scanLaneTicket(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// ListAdoptableLaneMirrors returns mirror rows that are safe candidates for a
// one-way promotion to native authority. It never returns synthetic lane
// snapshot projections, rows with a live claim/lease, or expired tickets.
func (s *Store) ListAdoptableLaneMirrors(ctx context.Context, limit int) ([]LaneTicket, error) {
	if s.preAuthoritySchema {
		return nil, nil
	}
	now := s.nowMS()
	q := `SELECT ` + s.laneTicketReadCols() + ` FROM lane_queue
	 WHERE authority=? AND state='queued' AND ` + laneSnapshotExcludeExpr() + `
	 AND claim_token_hash='' AND lease_expires_at=0
	 AND (not_before_at=0 OR not_before_at<=?) AND (expires_at=0 OR expires_at>?)
	 ORDER BY priority DESC, enqueued_at ASC, ticket_id ASC`
	args := []any{LaneAuthorityLegacyMirror, now, now}
	if limit > 0 {
		q += ` LIMIT ?`
		args = append(args, limit)
	}
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("bridgedb: list adoptable lane mirrors: %w", err)
	}
	defer rows.Close()
	var out []LaneTicket
	for rows.Next() {
		t, err := scanLaneTicket(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// AdoptLaneMirror promotes exactly one eligible mirror row to native authority.
// It changes no identity or lifecycle field and never deletes a row: the same
// ticket_id/dispatch_id stay in place, only authority changes. A row that a
// concurrent writer has claimed or completed since the candidate scan is left
// untouched and reported as not adopted.
func (s *Store) AdoptLaneMirror(ctx context.Context, ticketID string) (LaneTicket, bool, error) {
	if s.degraded != "" {
		return LaneTicket{}, false, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	if s.preAuthoritySchema {
		return LaneTicket{}, false, ErrConflict
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return LaneTicket{}, false, fmt.Errorf("bridgedb: begin adopt lane mirror: %w", err)
	}
	defer tx.Rollback()
	now := s.nowMS()
	res, err := tx.ExecContext(ctx,
		`UPDATE lane_queue SET authority=?, owner_instance_id='', claim_token_hash='', updated_at=?
		 WHERE ticket_id=? AND authority=? AND state='queued' AND `+laneSnapshotExcludeExpr()+`
		 AND claim_token_hash='' AND lease_expires_at=0
		 AND (not_before_at=0 OR not_before_at<=?) AND (expires_at=0 OR expires_at>?)`,
		LaneAuthorityNative, now, ticketID, LaneAuthorityLegacyMirror, now, now)
	if err != nil {
		return LaneTicket{}, false, fmt.Errorf("bridgedb: adopt lane mirror: %w", err)
	}
	n, _ := res.RowsAffected()
	if n != 1 {
		return LaneTicket{}, false, nil
	}
	t, err := scanLaneTicket(tx.QueryRowContext(ctx,
		`SELECT `+s.laneTicketReadCols()+` FROM lane_queue WHERE ticket_id=?`, ticketID))
	if err != nil {
		return LaneTicket{}, false, err
	}
	if err := tx.Commit(); err != nil {
		return LaneTicket{}, false, fmt.Errorf("bridgedb: commit adopt lane mirror: %w", err)
	}
	return t, true, nil
}

// LaneReclaim is one lease-expiry outcome. Action is "requeued" when the
// ticket went back to queued with backoff, or "failed" when attempts were
// exhausted.
type LaneReclaim struct {
	Ticket LaneTicket `json:"ticket"`
	Action string     `json:"action"`
}

// LaneRetryBackoff is exponential in the attempt that just failed, capped at
// max. It is shared by lease reclaim and the owner scheduler so both use one
// policy instead of two drifting formulas.
func LaneRetryBackoff(attempts int, base, max time.Duration) time.Duration {
	if base <= 0 {
		base = 5 * time.Second
	}
	if attempts < 1 {
		attempts = 1
	}
	d := base
	for i := 1; i < attempts; i++ {
		if max > 0 && d >= max/2 {
			d = max
			break
		}
		d *= 2
	}
	if max > 0 && d > max {
		d = max
	}
	return d
}

// ReclaimLaneLeases requeues every native ticket whose claim lease expired, or
// fails it when attempts are exhausted. Reclaim advances epoch, so the old
// claim token can never complete or heartbeat the ticket afterwards.
func (s *Store) ReclaimLaneLeases(ctx context.Context, base, max time.Duration) ([]LaneReclaim, error) {
	return s.ReclaimLaneLeasesIn(ctx, nil, base, max)
}

// ReclaimLaneLeasesIn is ReclaimLaneLeases restricted to the given working
// directories (the single-project rollout stage). An empty list means all.
func (s *Store) ReclaimLaneLeasesIn(ctx context.Context, workingDirs []string, base, max time.Duration) ([]LaneReclaim, error) {
	if s.degraded != "" {
		return nil, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	if s.preAuthoritySchema {
		return nil, nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("bridgedb: begin reclaim lane leases: %w", err)
	}
	defer tx.Rollback()
	now := s.nowMS()
	where, wargs := workdirFilter("working_dir", workingDirs)
	q := `SELECT ` + s.laneTicketReadCols() + ` FROM lane_queue
	 WHERE authority=? AND state IN ('granted','dispatched')
	 AND lease_expires_at>0 AND lease_expires_at<=?` + where + `
	 ORDER BY lease_expires_at ASC, ticket_id ASC`
	args := append([]any{LaneAuthorityNative, now}, wargs...)
	rows, err := tx.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("bridgedb: select expired lane leases: %w", err)
	}
	var expired []LaneTicket
	for rows.Next() {
		t, err := scanLaneTicket(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		expired = append(expired, t)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	out := make([]LaneReclaim, 0, len(expired))
	for _, t := range expired {
		maxAttempts := t.MaxAttempts
		if maxAttempts <= 0 {
			maxAttempts = defaultMaxAttempts
		}
		action := "requeued"
		state := "queued"
		notBefore := now + LaneRetryBackoff(t.Attempts, base, max).Milliseconds()
		lastError := fmt.Sprintf("lease expired; retry attempt %d/%d", t.Attempts, maxAttempts)
		finishedAt := int64(0)
		if t.Attempts >= maxAttempts {
			action = "failed"
			state = "failed"
			notBefore = 0
			lastError = fmt.Sprintf("lease expired after %d attempts", t.Attempts)
			finishedAt = now
		}
		res, err := tx.ExecContext(ctx,
			`UPDATE lane_queue SET state=?,not_before_at=?,granted_at=0,lease_expires_at=0,
			 claim_token_hash='',last_error=?,finished_at=?,epoch=epoch+1,updated_at=?
			 WHERE ticket_id=? AND authority=? AND epoch=? AND state IN ('granted','dispatched')`,
			state, notBefore, lastError, finishedAt, now, t.TicketID, LaneAuthorityNative, t.Epoch)
		if err != nil {
			return nil, fmt.Errorf("bridgedb: reclaim lane lease %s: %w", t.TicketID, err)
		}
		n, _ := res.RowsAffected()
		if n != 1 {
			// A concurrent heartbeat/complete won the race; leave it alone.
			continue
		}
		t.State = state
		t.NotBeforeAt = notBefore
		t.GrantedAt = 0
		t.LeaseExpiresAt = 0
		t.LastError = lastError
		t.FinishedAt = finishedAt
		t.Epoch++
		t.UpdatedAt = now
		out = append(out, LaneReclaim{Ticket: t, Action: action})
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("bridgedb: commit reclaim lane leases: %w", err)
	}
	return out, nil
}

// MarkLaneDispatchedOwned records the owner's handoff of a claimed ticket to a
// concrete dispatch. The owner identity plus epoch fence the write; the claim
// token itself stays with the worker and is never persisted in plaintext.
func (s *Store) MarkLaneDispatchedOwned(ctx context.Context, ticketID, owner string, epoch int64, backend, externalID string) error {
	if s.degraded != "" {
		return fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	if strings.TrimSpace(owner) == "" {
		return fmt.Errorf("%w: owner is empty", ErrInvalid)
	}
	if len(backend) > 128 || len(externalID) > 256 {
		return fmt.Errorf("%w: dispatch identity too long", ErrInvalid)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("bridgedb: begin dispatch lane ticket: %w", err)
	}
	defer tx.Rollback()
	now := s.nowMS()
	current, err := nativeLaneEpochTx(ctx, tx, ticketID)
	if err != nil {
		return err
	}
	if err := ValidateAttemptEpoch(current, epoch); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx,
		`UPDATE lane_queue SET state='dispatched',dispatched_at=?,
		 backend=CASE WHEN ?<>'' THEN ? ELSE backend END,
		 payload_json=CASE WHEN ?<>'' THEN json_set(payload_json,'$.external_id',?) ELSE payload_json END,
		 updated_at=?
		 WHERE ticket_id=? AND authority=? AND owner_instance_id=? AND state='granted' AND epoch=?`,
		now, backend, backend, externalID, externalID, now, ticketID, LaneAuthorityNative, owner, epoch)
	if err != nil {
		return fmt.Errorf("bridgedb: dispatch lane ticket: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrConflict
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("bridgedb: commit dispatch lane ticket: %w", err)
	}
	return nil
}

// CompleteLaneOwned is the owner-side terminal transition for a ticket this
// process claimed. It is fenced by owner_instance_id and epoch instead of the
// worker's plaintext token, which the owner deliberately does not retain.
func (s *Store) CompleteLaneOwned(ctx context.Context, ticketID, owner string, epoch int64, state, lastError string) error {
	return s.completeLane(ctx, ticketID, "", owner, epoch, state, lastError)
}

func (s *Store) completeLane(ctx context.Context, ticketID, claimToken, owner string, epoch int64, state, lastError string) error {
	if s.degraded != "" {
		return fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	if state != "completed" && state != "failed" && state != "cancelled" {
		return fmt.Errorf("%w: terminal state %q", ErrInvalid, state)
	}
	if len(lastError) > 2048 {
		return fmt.Errorf("%w: last_error too long", ErrInvalid)
	}
	if claimToken == "" && strings.TrimSpace(owner) == "" {
		return fmt.Errorf("%w: claim token or owner is required", ErrInvalid)
	}
	now := s.nowMS()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("bridgedb: begin complete lane ticket: %w", err)
	}
	defer tx.Rollback()
	current, err := nativeLaneEpochTx(ctx, tx, ticketID)
	if err != nil {
		return err
	}
	if err := ValidateAttemptEpoch(current, epoch); err != nil {
		return err
	}
	actorWhere := `claim_token_hash=?`
	actorArgs := []any{tokenHash(claimToken)}
	if claimToken == "" {
		actorWhere = `owner_instance_id=?`
		actorArgs = []any{owner}
	}
	args := []any{state, now, lastError, now, ticketID, LaneAuthorityNative}
	args = append(args, actorArgs...)
	args = append(args, epoch)
	res, err := tx.ExecContext(ctx,
		`UPDATE lane_queue SET state=?, finished_at=?, last_error=?, updated_at=?
		 WHERE ticket_id=? AND authority=? AND `+actorWhere+` AND state IN ('granted','dispatched') AND epoch=?`,
		args...)
	if err != nil {
		return fmt.Errorf("bridgedb: complete lane ticket: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrConflict
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("bridgedb: commit complete lane ticket: %w", err)
	}
	return nil
}

// NativeLaneTickets returns native tickets in the given states, optionally
// restricted to working directories. It is the owner scheduler's read side.
func (s *Store) NativeLaneTickets(ctx context.Context, states []string, workingDirs []string, limit int) ([]LaneTicket, error) {
	if s.preAuthoritySchema || len(states) == 0 {
		return nil, nil
	}
	stateArgs := make([]any, 0, len(states))
	for _, st := range states {
		stateArgs = append(stateArgs, st)
	}
	where, wargs := workdirFilter("working_dir", workingDirs)
	q := `SELECT ` + s.laneTicketReadCols() + ` FROM lane_queue
	 WHERE authority=? AND state IN (` + sqlPlaceholders(len(states)) + `)` + where + `
	 ORDER BY priority DESC, enqueued_at ASC, ticket_id ASC`
	args := append([]any{LaneAuthorityNative}, stateArgs...)
	args = append(args, wargs...)
	if limit > 0 {
		q += ` LIMIT ?`
		args = append(args, limit)
	}
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("bridgedb: list native lane tickets: %w", err)
	}
	defer rows.Close()
	var out []LaneTicket
	for rows.Next() {
		t, err := scanLaneTicket(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// CountNativeLaneActive counts native non-terminal tickets (the cutover ready
// pool). Working directories restrict it to the single-project stage.
func (s *Store) CountNativeLaneActive(ctx context.Context, workingDirs []string) (int, error) {
	if s.preAuthoritySchema {
		return 0, nil
	}
	where, args := workdirFilter("working_dir", workingDirs)
	q := `SELECT COUNT(*) FROM lane_queue WHERE authority=? AND state IN ('queued','granted','dispatched')` + where
	args = append([]any{LaneAuthorityNative}, args...)
	var n int
	if err := s.db.QueryRowContext(ctx, q, args...).Scan(&n); err != nil {
		return 0, fmt.Errorf("bridgedb: count active lane tickets: %w", err)
	}
	return n, nil
}

// ExpiredLaneLeases is the shadow read side for reclaim: it reports what the
// real reclaim would touch without changing any row.
func (s *Store) ExpiredLaneLeases(ctx context.Context, workingDirs []string) ([]LaneTicket, error) {
	if s.preAuthoritySchema {
		return nil, nil
	}
	now := s.nowMS()
	where, args := workdirFilter("working_dir", workingDirs)
	q := `SELECT ` + s.laneTicketReadCols() + ` FROM lane_queue
	 WHERE authority=? AND state IN ('granted','dispatched')
	 AND lease_expires_at>0 AND lease_expires_at<=?` + where + `
	 ORDER BY lease_expires_at ASC, ticket_id ASC`
	args = append([]any{LaneAuthorityNative, now}, args...)
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("bridgedb: list expired lane leases: %w", err)
	}
	defer rows.Close()
	var out []LaneTicket
	for rows.Next() {
		t, err := scanLaneTicket(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}
