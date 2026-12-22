package bridgedb

import (
	"context"
	"errors"
	"testing"
)

func TestTrunkGateRunRecordIsImmutableAndLookupByTree(t *testing.T) {
	ctx := context.Background()
	st := openPipelineTestStore(t)
	in := TrunkGateRun{
		RunID: "run-1", Repo: "bridge", TrainID: "train-1",
		CandidateParentSHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		CandidateHeadSHA:   "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		TreeHash:           "cccccccccccccccccccccccccccccccccccccccc",
		Runner:             "merge-gate", Verdict: "GREEN",
		AffectedJSON: `["scripts/merge-gate.sh"]`, Command: "scripts/merge-gate.sh -C tree",
		DurationMS: 12, OutputExcerpt: "MERGE_GATE=PASS", CreatedAtMS: 1000, UpdatedAtMS: 1000,
	}
	saved, err := st.RecordTrunkGateRun(ctx, in)
	if err != nil {
		t.Fatalf("record: %v", err)
	}
	if saved.RunID != "run-1" {
		t.Fatalf("saved=%+v", saved)
	}
	// Identical replay is idempotent.
	if _, err := st.RecordTrunkGateRun(ctx, in); err != nil {
		t.Fatalf("idempotent replay: %v", err)
	}
	// Same run id with different content is a conflict: evidence is immutable.
	conflict := in
	conflict.Verdict = "RED"
	if _, err := st.RecordTrunkGateRun(ctx, conflict); !errors.Is(err, ErrConflict) {
		t.Fatalf("conflict err=%v want ErrConflict", err)
	}
	// Newer run for the same tree is the latest observation.
	newer := in
	newer.RunID = "run-2"
	newer.Verdict = "UNKNOWN"
	newer.CreatedAtMS, newer.UpdatedAtMS = 2000, 2000
	if _, err := st.RecordTrunkGateRun(ctx, newer); err != nil {
		t.Fatalf("record newer: %v", err)
	}
	latest, err := st.LatestTrunkGateRunByTree(ctx, "bridge", in.TreeHash)
	if err != nil {
		t.Fatalf("latest: %v", err)
	}
	if latest.RunID != "run-2" || latest.Verdict != "UNKNOWN" {
		t.Fatalf("latest=%+v want run-2 UNKNOWN", latest)
	}
	if _, err := st.LatestTrunkGateRunByTree(ctx, "bridge", "dddddddddddddddddddddddddddddddddddddddd"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing tree err=%v want ErrNotFound", err)
	}
	if _, err := st.RecordTrunkGateRun(ctx, TrunkGateRun{}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("empty run err=%v want ErrInvalid", err)
	}
}

func TestTrunkBranchLockIsSingleOwnerAndCAS(t *testing.T) {
	ctx := context.Background()
	st := openPipelineTestStore(t)
	if _, err := st.AcquireTrunkBranchLock(ctx, "", "refs/heads/main", "t1", 1000); !errors.Is(err, ErrInvalid) {
		t.Fatalf("empty repo err=%v want ErrInvalid", err)
	}
	first, err := st.AcquireTrunkBranchLock(ctx, "bridge", "refs/heads/main", "t1", 1000)
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	if first.LockedTrainID != "t1" || first.LockAcquiredAtMS != 1000 {
		t.Fatalf("first=%+v", first)
	}
	// Same train re-acquire is idempotent; another train is refused.
	if _, err := st.AcquireTrunkBranchLock(ctx, "bridge", "refs/heads/main", "t1", 1100); err != nil {
		t.Fatalf("same train re-acquire: %v", err)
	}
	if _, err := st.AcquireTrunkBranchLock(ctx, "bridge", "refs/heads/main", "t2", 1200); !errors.Is(err, ErrConflict) {
		t.Fatalf("second train err=%v want ErrConflict", err)
	}
	// Only the owner can release.
	if _, err := st.ReleaseTrunkBranchLock(ctx, "bridge", "refs/heads/main", "t2", 1300); !errors.Is(err, ErrConflict) {
		t.Fatalf("non-owner release err=%v want ErrConflict", err)
	}
	if _, err := st.ReleaseTrunkBranchLock(ctx, "bridge", "refs/heads/main", "t1", 1400); err != nil {
		t.Fatalf("owner release: %v", err)
	}
	if _, err := st.AcquireTrunkBranchLock(ctx, "bridge", "refs/heads/main", "t2", 1500); err != nil {
		t.Fatalf("acquire after release: %v", err)
	}
}

func TestTrunkBranchRefObservationPreservesLock(t *testing.T) {
	ctx := context.Background()
	st := openPipelineTestStore(t)
	if _, err := st.AcquireTrunkBranchLock(ctx, "bridge", "refs/heads/main", "t1", 1000); err != nil {
		t.Fatal(err)
	}
	ref, err := st.UpsertTrunkBranchRef(ctx, TrunkBranchRef{
		Repo: "bridge", Ref: "refs/heads/main",
		HeadSHA:     "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		TreeSHA:     "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		UpdatedAtMS: 1100,
	})
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if ref.LockedTrainID != "t1" || ref.HeadSHA == "" {
		t.Fatalf("observation must preserve the active lock: %+v", ref)
	}
	if _, err := st.UpsertTrunkBranchRef(ctx, TrunkBranchRef{Repo: "bridge", Ref: "refs/heads/main"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("empty head err=%v want ErrInvalid", err)
	}
}
