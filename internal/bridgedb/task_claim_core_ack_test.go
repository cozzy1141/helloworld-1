package bridgedb

import (
	"reflect"
	"testing"
	"time"
)

// These tests are the fail-first fixture for the claim-ack escalation slice.
// They reference DecideTaskClaimAck before it exists, so the base tree is RED
// with "undefined: DecideTaskClaimAck"; the implementation makes the same
// fixture GREEN without weakening an assertion.

func ms(d time.Duration) int64 { return d.Milliseconds() }

func TestDecideTaskClaimAck(t *testing.T) {
	now := int64(1_700_000_000_000)
	base := TaskClaimAckState{
		State:          TaskStateClaimed,
		NowMS:          now,
		ClaimedAtMS:    now - ms(time.Minute),
		ClaimExpiresAt: now + ms(30*time.Minute),
		Priority:       10,
	}
	policy := TaskClaimAckPolicy{AckTimeout: 5 * time.Minute, P0Priority: 100}
	claimDeadline := base.ClaimedAtMS + ms(policy.AckTimeout)

	cases := []struct {
		name          string
		mod           func(*TaskClaimAckState)
		policy        *TaskClaimAckPolicy
		wantAction    TaskClaimAckAction
		wantReason    string
		wantPriority  int
		wantEscalated bool
		wantRelease   bool
	}{
		{
			name: "ack pending within timeout", wantAction: TaskClaimAckWait,
			wantReason: "awaiting_ack", wantPriority: 10,
		},
		{
			name: "ack exactly at deadline is on time",
			mod: func(s *TaskClaimAckState) {
				s.AckedAtMS = claimDeadline
				s.NowMS = claimDeadline
			},
			wantAction: TaskClaimAckWait, wantReason: "acked", wantPriority: 10,
		},
		{
			name: "ack deadline reached without ack",
			mod: func(s *TaskClaimAckState) {
				s.NowMS = claimDeadline
			},
			wantAction: TaskClaimAckEscalateP0, wantReason: "ack_deadline_exceeded",
			wantPriority: 100, wantEscalated: true,
		},
		{
			name: "late ack escalates",
			mod: func(s *TaskClaimAckState) {
				s.AckedAtMS = claimDeadline + 1
				s.NowMS = claimDeadline + 1
			},
			wantAction: TaskClaimAckEscalateP0, wantReason: "late_ack",
			wantPriority: 100, wantEscalated: true,
		},
		{
			name: "claim expiry without ack releases",
			mod: func(s *TaskClaimAckState) {
				s.NowMS = s.ClaimExpiresAt
			},
			wantAction: TaskClaimAckEscalateP0, wantReason: "claim_expired_without_ack",
			wantPriority: 100, wantEscalated: true, wantRelease: true,
		},
		{
			name: "claim expiry after ack releases",
			mod: func(s *TaskClaimAckState) {
				s.AckedAtMS = s.ClaimedAtMS + ms(time.Minute)
				s.NowMS = s.ClaimExpiresAt
			},
			wantAction: TaskClaimAckEscalateP0, wantReason: "claim_expired_after_ack",
			wantPriority: 100, wantEscalated: true, wantRelease: true,
		},
		{
			name: "sla deadline after ack escalates",
			mod: func(s *TaskClaimAckState) {
				s.AckedAtMS = s.ClaimedAtMS + ms(time.Minute)
				s.SLADeadlineAt = s.NowMS
			},
			wantAction: TaskClaimAckEscalateP0, wantReason: "sla_deadline_exceeded",
			wantPriority: 100, wantEscalated: true,
		},
		{
			name: "already p0 holds",
			mod: func(s *TaskClaimAckState) {
				s.Priority = 100
				s.NowMS = claimDeadline
			},
			wantAction: TaskClaimAckHoldP0, wantReason: "ack_deadline_exceeded",
			wantPriority: 100,
		},
		{
			name: "higher priority is never lowered",
			mod: func(s *TaskClaimAckState) {
				s.Priority = 150
				s.NowMS = claimDeadline
			},
			wantAction: TaskClaimAckHoldP0, wantReason: "ack_deadline_exceeded",
			wantPriority: 150,
		},
		{
			name: "terminal state waits",
			mod: func(s *TaskClaimAckState) {
				s.State = TaskStateDone
			},
			wantAction: TaskClaimAckWait, wantReason: "terminal", wantPriority: 10,
		},
		{
			name: "queued without claim waits",
			mod: func(s *TaskClaimAckState) {
				s.State = TaskStateQueued
				s.ClaimedAtMS = 0
				s.ClaimExpiresAt = 0
			},
			wantAction: TaskClaimAckWait, wantReason: "no_claim", wantPriority: 10,
		},
		{
			name: "explicit ack deadline override",
			mod: func(s *TaskClaimAckState) {
				s.AckDeadlineMS = s.ClaimedAtMS + ms(time.Minute)
				s.NowMS = s.AckDeadlineMS
			},
			wantAction: TaskClaimAckEscalateP0, wantReason: "ack_deadline_exceeded",
			wantPriority: 100, wantEscalated: true,
		},
		{
			name: "ack before now waits",
			mod: func(s *TaskClaimAckState) {
				s.AckedAtMS = s.ClaimedAtMS + ms(time.Minute)
				s.NowMS = s.ClaimedAtMS + ms(2*time.Minute)
			},
			wantAction: TaskClaimAckWait, wantReason: "acked", wantPriority: 10,
		},
		{
			name: "invalid ack before claim",
			mod: func(s *TaskClaimAckState) {
				s.AckedAtMS = s.ClaimedAtMS - 1
			},
			wantAction: TaskClaimAckInvalid, wantReason: "invalid_acked_at", wantPriority: 10,
		},
		{
			name: "invalid claim in future",
			mod: func(s *TaskClaimAckState) {
				s.ClaimedAtMS = s.NowMS + 1
			},
			wantAction: TaskClaimAckInvalid, wantReason: "invalid_claimed_at", wantPriority: 10,
		},
		{
			name:       "invalid negative ack timeout",
			policy:     &TaskClaimAckPolicy{AckTimeout: -time.Second, P0Priority: 100},
			wantAction: TaskClaimAckInvalid, wantReason: "invalid_ack_timeout", wantPriority: 10,
		},
		{
			name:       "invalid negative p0 priority",
			policy:     &TaskClaimAckPolicy{AckTimeout: time.Minute, P0Priority: -1},
			wantAction: TaskClaimAckInvalid, wantReason: "invalid_p0_priority", wantPriority: 10,
		},
		{
			name: "invalid ack deadline before claim",
			mod: func(s *TaskClaimAckState) {
				s.AckDeadlineMS = s.ClaimedAtMS - 1
			},
			wantAction: TaskClaimAckInvalid, wantReason: "invalid_ack_deadline", wantPriority: 10,
		},
		{
			name: "invalid claim expiry before claim",
			mod: func(s *TaskClaimAckState) {
				s.ClaimExpiresAt = s.ClaimedAtMS - 1
			},
			wantAction: TaskClaimAckInvalid, wantReason: "invalid_claim_expires", wantPriority: 10,
		},
		{
			name: "invalid ack without claim",
			mod: func(s *TaskClaimAckState) {
				s.State = TaskStateQueued
				s.ClaimedAtMS = 0
				s.AckedAtMS = s.NowMS - 1
			},
			wantAction: TaskClaimAckInvalid, wantReason: "invalid_acked_at", wantPriority: 10,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := base
			if tc.mod != nil {
				tc.mod(&st)
			}
			p := policy
			if tc.policy != nil {
				p = *tc.policy
			}
			got := DecideTaskClaimAck(st, p)
			if got.Action != tc.wantAction || got.Reason != tc.wantReason ||
				got.Priority != tc.wantPriority || got.Escalated != tc.wantEscalated ||
				got.ReleaseClaim != tc.wantRelease {
				t.Fatalf("DecideTaskClaimAck(%+v, %+v) = %+v, want action=%s reason=%s priority=%d escalated=%t release=%t",
					st, p, got, tc.wantAction, tc.wantReason, tc.wantPriority, tc.wantEscalated, tc.wantRelease)
			}
			if again := DecideTaskClaimAck(st, p); !reflect.DeepEqual(got, again) {
				t.Fatalf("not idempotent: first=%+v second=%+v", got, again)
			}
		})
	}
}
