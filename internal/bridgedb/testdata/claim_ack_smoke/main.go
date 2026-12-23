// Command claim_ack_smoke calls the public claim-ack machine core with real
// observations and checks the returned decisions. It is a smoke, not a unit
// test: it lives outside the package (testdata is ignored by ./... patterns)
// and exercises the exported interface the way a shadow caller would.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func main() {
	now := int64(1_700_000_000_000)
	claimed := now - time.Minute.Milliseconds()
	policy := bridgedb.TaskClaimAckPolicy{AckTimeout: 5 * time.Minute, P0Priority: 100}
	base := bridgedb.TaskClaimAckState{
		State: bridgedb.TaskStateClaimed, NowMS: now, ClaimedAtMS: claimed,
		ClaimExpiresAt: now + 30*time.Minute.Milliseconds(), Priority: 10,
	}

	cases := []struct {
		name    string
		state   bridgedb.TaskClaimAckState
		want    bridgedb.TaskClaimAckAction
		reason  string
		release bool
	}{
		{
			name: "ack pending", state: base,
			want: bridgedb.TaskClaimAckWait, reason: "awaiting_ack",
		},
		{
			name: "ack deadline exceeded",
			state: func() bridgedb.TaskClaimAckState {
				s := base
				s.NowMS = claimed + policy.AckTimeout.Milliseconds()
				return s
			}(),
			want: bridgedb.TaskClaimAckEscalateP0, reason: "ack_deadline_exceeded",
		},
		{
			name: "already p0",
			state: func() bridgedb.TaskClaimAckState {
				s := base
				s.Priority = 100
				s.NowMS = claimed + policy.AckTimeout.Milliseconds()
				return s
			}(),
			want: bridgedb.TaskClaimAckHoldP0, reason: "ack_deadline_exceeded",
		},
		{
			name: "lease expired",
			state: func() bridgedb.TaskClaimAckState {
				s := base
				s.NowMS = s.ClaimExpiresAt
				return s
			}(),
			want: bridgedb.TaskClaimAckEscalateP0, reason: "claim_expired_without_ack", release: true,
		},
		{
			name: "acked within deadline",
			state: func() bridgedb.TaskClaimAckState {
				s := base
				s.AckedAtMS = claimed + time.Minute.Milliseconds()
				return s
			}(),
			want: bridgedb.TaskClaimAckWait, reason: "acked",
		},
		{
			name: "ack before claim is refused",
			state: func() bridgedb.TaskClaimAckState {
				s := base
				s.AckedAtMS = claimed - 1
				return s
			}(),
			want: bridgedb.TaskClaimAckInvalid, reason: "invalid_acked_at",
		},
	}

	failed := 0
	for _, tc := range cases {
		got := bridgedb.DecideTaskClaimAck(tc.state, policy)
		raw, _ := json.Marshal(got)
		ok := got.Action == tc.want && got.Reason == tc.reason && got.ReleaseClaim == tc.release
		status := "PASS"
		if !ok {
			status = "FAIL"
			failed++
		}
		fmt.Printf("%s %-26s want=%s/%s release=%t got=%s\n", status, tc.name, tc.want, tc.reason, tc.release, raw)
	}
	if failed != 0 {
		fmt.Fprintf(os.Stderr, "claim ack smoke: %d case(s) failed\n", failed)
		os.Exit(1)
	}
	fmt.Printf("claim ack smoke: %d/%d cases passed\n", len(cases), len(cases))
}
