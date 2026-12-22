package bridgedb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

// TrunkGateRun is one immutable whole-tree gate run (gate_runs row).
type TrunkGateRun struct {
	RunID              string `json:"run_id"`
	Repo               string `json:"repo"`
	TrainID            string `json:"train_id"`
	CandidateParentSHA string `json:"candidate_parent_sha"`
	CandidateHeadSHA   string `json:"candidate_head_sha"`
	TreeHash           string `json:"tree_hash"`
	Runner             string `json:"runner"`
	Verdict            string `json:"verdict"`
	AffectedJSON       string `json:"affected_json"`
	Command            string `json:"command"`
	DurationMS         int64  `json:"duration_ms"`
	OutputExcerpt      string `json:"output_excerpt"`
	CreatedAtMS        int64  `json:"created_at_ms"`
	UpdatedAtMS        int64  `json:"updated_at_ms"`
	MetadataJSON       string `json:"metadata_json"`
}

// TrunkBranchRef is observed branch state plus the per-repo land lock
// (branch_refs row).
type TrunkBranchRef struct {
	Repo             string `json:"repo"`
	Ref              string `json:"ref"`
	HeadSHA          string `json:"head_sha"`
	TreeSHA          string `json:"tree_sha"`
	TestedTreeHash   string `json:"tested_tree_hash"`
	LockedTrainID    string `json:"locked_train_id"`
	LockAcquiredAtMS int64  `json:"lock_acquired_at_ms"`
	CreatedAtMS      int64  `json:"created_at_ms"`
	UpdatedAtMS      int64  `json:"updated_at_ms"`
	MetadataJSON     string `json:"metadata_json"`
}

const trunkGateRunCols = `run_id,repo,train_id,candidate_parent_sha,candidate_head_sha,tree_hash,runner,verdict,affected_json,command,duration_ms,output_excerpt,created_at_ms,updated_at_ms,metadata_json`
const trunkBranchRefCols = `repo,ref,head_sha,tree_sha,tested_tree_hash,locked_train_id,lock_acquired_at_ms,created_at_ms,updated_at_ms,metadata_json`

func scanTrunkGateRun(row rowScanner) (TrunkGateRun, error) {
	var r TrunkGateRun
	err := row.Scan(&r.RunID, &r.Repo, &r.TrainID, &r.CandidateParentSHA, &r.CandidateHeadSHA,
		&r.TreeHash, &r.Runner, &r.Verdict, &r.AffectedJSON, &r.Command, &r.DurationMS,
		&r.OutputExcerpt, &r.CreatedAtMS, &r.UpdatedAtMS, &r.MetadataJSON)
	if errors.Is(err, sql.ErrNoRows) {
		return TrunkGateRun{}, ErrNotFound
	}
	if err != nil {
		return TrunkGateRun{}, fmt.Errorf("bridgedb: scan trunk gate run: %w", err)
	}
	return r, nil
}

func scanTrunkBranchRef(row rowScanner) (TrunkBranchRef, error) {
	var r TrunkBranchRef
	err := row.Scan(&r.Repo, &r.Ref, &r.HeadSHA, &r.TreeSHA, &r.TestedTreeHash,
		&r.LockedTrainID, &r.LockAcquiredAtMS, &r.CreatedAtMS, &r.UpdatedAtMS, &r.MetadataJSON)
	if errors.Is(err, sql.ErrNoRows) {
		return TrunkBranchRef{}, ErrNotFound
	}
	if err != nil {
		return TrunkBranchRef{}, fmt.Errorf("bridgedb: scan trunk branch ref: %w", err)
	}
	return r, nil
}

func validTrunkVerdict(v string) bool {
	return v == "GREEN" || v == "RED" || v == "UNKNOWN"
}

func normalizeTrunkGateRun(in TrunkGateRun, nowMS int64) (TrunkGateRun, error) {
	in.RunID = strings.TrimSpace(in.RunID)
	in.Repo = strings.TrimSpace(in.Repo)
	if in.RunID == "" || in.Repo == "" {
		return in, fmt.Errorf("%w: trunk gate run_id and repo required", ErrInvalid)
	}
	in.TrainID = strings.TrimSpace(in.TrainID)
	in.CandidateParentSHA = strings.TrimSpace(in.CandidateParentSHA)
	in.CandidateHeadSHA = strings.TrimSpace(in.CandidateHeadSHA)
	in.TreeHash = strings.TrimSpace(in.TreeHash)
	if in.CandidateParentSHA == "" || in.CandidateHeadSHA == "" || in.TreeHash == "" {
		return in, fmt.Errorf("%w: trunk gate candidate parent/head/tree required", ErrInvalid)
	}
	in.Runner = strings.TrimSpace(in.Runner)
	in.Verdict = strings.ToUpper(strings.TrimSpace(in.Verdict))
	if !validTrunkVerdict(in.Verdict) {
		return in, fmt.Errorf("%w: trunk gate verdict %q", ErrInvalid, in.Verdict)
	}
	if in.DurationMS < 0 {
		in.DurationMS = 0
	}
	affected, err := normalizeJSON(in.AffectedJSON, 65536)
	if err != nil {
		return in, fmt.Errorf("trunk gate affected_json: %w", err)
	}
	in.AffectedJSON = affected
	if in.Command == "" {
		in.Command = "[]"
	}
	meta, err := normalizeJSON(in.MetadataJSON, 65536)
	if err != nil {
		return in, fmt.Errorf("trunk gate metadata_json: %w", err)
	}
	in.MetadataJSON = meta
	if in.CreatedAtMS <= 0 {
		in.CreatedAtMS = nowMS
	}
	if in.UpdatedAtMS <= 0 {
		in.UpdatedAtMS = in.CreatedAtMS
	}
	return in, nil
}

func trunkGateRunEqual(a, b TrunkGateRun) bool {
	return a == b
}

// RecordTrunkGateRun appends immutable gate evidence. Replaying the identical
// run_id is a no-op; reusing it with different content is a conflict.
func (s *Store) RecordTrunkGateRun(ctx context.Context, in TrunkGateRun) (TrunkGateRun, error) {
	if s.degraded != "" {
		return TrunkGateRun{}, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	now := s.nowMS()
	in, err := normalizeTrunkGateRun(in, now)
	if err != nil {
		return TrunkGateRun{}, err
	}
	existing, err := scanTrunkGateRun(s.db.QueryRowContext(ctx,
		`SELECT `+trunkGateRunCols+` FROM gate_runs WHERE run_id=?`, in.RunID))
	if err == nil {
		if !trunkGateRunEqual(existing, in) {
			return TrunkGateRun{}, fmt.Errorf("%w: gate run %q is immutable and already differs", ErrConflict, in.RunID)
		}
		return existing, nil
	}
	if !errors.Is(err, ErrNotFound) {
		return TrunkGateRun{}, err
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO gate_runs(`+trunkGateRunCols+`)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		in.RunID, in.Repo, in.TrainID, in.CandidateParentSHA, in.CandidateHeadSHA,
		in.TreeHash, in.Runner, in.Verdict, in.AffectedJSON, in.Command, in.DurationMS,
		in.OutputExcerpt, in.CreatedAtMS, in.UpdatedAtMS, in.MetadataJSON); err != nil {
		return TrunkGateRun{}, fmt.Errorf("bridgedb: record trunk gate run: %w", err)
	}
	return in, nil
}

// GetTrunkGateRun reads one evidence row.
func (s *Store) GetTrunkGateRun(ctx context.Context, runID string) (TrunkGateRun, error) {
	if strings.TrimSpace(runID) == "" {
		return TrunkGateRun{}, fmt.Errorf("%w: run_id required", ErrInvalid)
	}
	return scanTrunkGateRun(s.db.QueryRowContext(ctx,
		`SELECT `+trunkGateRunCols+` FROM gate_runs WHERE run_id=?`, runID))
}

// LatestTrunkGateRunByTree returns the newest evidence for a tested tree.
func (s *Store) LatestTrunkGateRunByTree(ctx context.Context, repo, treeHash string) (TrunkGateRun, error) {
	repo, treeHash = strings.TrimSpace(repo), strings.TrimSpace(treeHash)
	if repo == "" || treeHash == "" {
		return TrunkGateRun{}, fmt.Errorf("%w: repo and tree_hash required", ErrInvalid)
	}
	return scanTrunkGateRun(s.db.QueryRowContext(ctx,
		`SELECT `+trunkGateRunCols+` FROM gate_runs WHERE repo=? AND tree_hash=?
		 ORDER BY created_at_ms DESC, run_id DESC LIMIT 1`, repo, treeHash))
}

// GetTrunkBranchRef reads one observed ref/lock row.
func (s *Store) GetTrunkBranchRef(ctx context.Context, repo, ref string) (TrunkBranchRef, error) {
	repo, ref = strings.TrimSpace(repo), strings.TrimSpace(ref)
	if repo == "" || ref == "" {
		return TrunkBranchRef{}, fmt.Errorf("%w: repo and ref required", ErrInvalid)
	}
	return scanTrunkBranchRef(s.db.QueryRowContext(ctx,
		`SELECT `+trunkBranchRefCols+` FROM branch_refs WHERE repo=? AND ref=?`, repo, ref))
}

// UpsertTrunkBranchRef records observed ref state without touching the active
// land lock.
func (s *Store) UpsertTrunkBranchRef(ctx context.Context, in TrunkBranchRef) (TrunkBranchRef, error) {
	if s.degraded != "" {
		return TrunkBranchRef{}, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	in.Repo, in.Ref = strings.TrimSpace(in.Repo), strings.TrimSpace(in.Ref)
	if in.Repo == "" || in.Ref == "" {
		return TrunkBranchRef{}, fmt.Errorf("%w: repo and ref required", ErrInvalid)
	}
	in.HeadSHA = strings.TrimSpace(in.HeadSHA)
	if in.HeadSHA == "" {
		return TrunkBranchRef{}, fmt.Errorf("%w: head_sha required", ErrInvalid)
	}
	now := s.nowMS()
	meta, err := normalizeJSON(in.MetadataJSON, 65536)
	if err != nil {
		return TrunkBranchRef{}, fmt.Errorf("trunk branch ref metadata: %w", err)
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO branch_refs(repo,ref,head_sha,tree_sha,tested_tree_hash,metadata_json,created_at_ms,updated_at_ms)
		VALUES(?,?,?,?,?,?,?,?)
		ON CONFLICT(repo,ref) DO UPDATE SET
			head_sha=excluded.head_sha, tree_sha=excluded.tree_sha,
			tested_tree_hash=excluded.tested_tree_hash, metadata_json=excluded.metadata_json,
			updated_at_ms=excluded.updated_at_ms`,
		in.Repo, in.Ref, in.HeadSHA, in.TreeSHA, in.TestedTreeHash, meta, now, now); err != nil {
		return TrunkBranchRef{}, fmt.Errorf("bridgedb: upsert trunk branch ref: %w", err)
	}
	return s.GetTrunkBranchRef(ctx, in.Repo, in.Ref)
}

// AcquireTrunkBranchLock takes the single per-ref land lock. Same owner is
// idempotent; a different train is ErrConflict.
func (s *Store) AcquireTrunkBranchLock(ctx context.Context, repo, ref, trainID string, nowMS int64) (TrunkBranchRef, error) {
	if s.degraded != "" {
		return TrunkBranchRef{}, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	repo, ref, trainID = strings.TrimSpace(repo), strings.TrimSpace(ref), strings.TrimSpace(trainID)
	if repo == "" || ref == "" || trainID == "" {
		return TrunkBranchRef{}, fmt.Errorf("%w: repo, ref and train_id required", ErrInvalid)
	}
	if nowMS <= 0 {
		nowMS = s.nowMS()
	}
	res, err := s.db.ExecContext(ctx, `INSERT INTO branch_refs(repo,ref,locked_train_id,lock_acquired_at_ms,created_at_ms,updated_at_ms)
		VALUES(?,?,?,?,?,?)
		ON CONFLICT(repo,ref) DO UPDATE SET
			locked_train_id=excluded.locked_train_id,
			lock_acquired_at_ms=CASE WHEN branch_refs.locked_train_id='' THEN excluded.lock_acquired_at_ms ELSE branch_refs.lock_acquired_at_ms END,
			updated_at_ms=excluded.updated_at_ms
		WHERE branch_refs.locked_train_id='' OR branch_refs.locked_train_id=excluded.locked_train_id`,
		repo, ref, trainID, nowMS, nowMS, nowMS)
	if err != nil {
		return TrunkBranchRef{}, fmt.Errorf("bridgedb: acquire trunk branch lock: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return TrunkBranchRef{}, err
	} else if n == 0 {
		return TrunkBranchRef{}, fmt.Errorf("%w: branch %s/%s is locked by another train", ErrConflict, repo, ref)
	}
	return s.GetTrunkBranchRef(ctx, repo, ref)
}

// ReleaseTrunkBranchLock clears the lock only when trainID owns it.
func (s *Store) ReleaseTrunkBranchLock(ctx context.Context, repo, ref, trainID string, nowMS int64) (TrunkBranchRef, error) {
	if s.degraded != "" {
		return TrunkBranchRef{}, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	repo, ref, trainID = strings.TrimSpace(repo), strings.TrimSpace(ref), strings.TrimSpace(trainID)
	if repo == "" || ref == "" || trainID == "" {
		return TrunkBranchRef{}, fmt.Errorf("%w: repo, ref and train_id required", ErrInvalid)
	}
	if nowMS <= 0 {
		nowMS = s.nowMS()
	}
	res, err := s.db.ExecContext(ctx, `UPDATE branch_refs SET locked_train_id='', lock_acquired_at_ms=0, updated_at_ms=?
		WHERE repo=? AND ref=? AND locked_train_id=?`, nowMS, repo, ref, trainID)
	if err != nil {
		return TrunkBranchRef{}, fmt.Errorf("bridgedb: release trunk branch lock: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return TrunkBranchRef{}, err
	} else if n == 0 {
		return TrunkBranchRef{}, fmt.Errorf("%w: branch %s/%s is not locked by train %s", ErrConflict, repo, ref, trainID)
	}
	return s.GetTrunkBranchRef(ctx, repo, ref)
}
