package lanelledger

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

// ClaimLaneResult is the JSON/CLI view of a lane claim. HTTPStatus mirrors the
// API contract (200 claimed, 409 conflict) so CLI probes can assert the same
// single-writer fencing semantics as the HTTP surface.
type ClaimLaneResult struct {
	HTTPStatus int    `json:"http_status"`
	Status     string `json:"status"`
	LaneID     string `json:"lane_id"`
	Owner      string `json:"owner,omitempty"`
	ClaimedBy  string `json:"claimed_by,omitempty"`
	ClaimToken string `json:"claim_token,omitempty"`
	Epoch      int64  `json:"epoch,omitempty"`
	Error      string `json:"error,omitempty"`
}

// ClaimLane atomically claims one lane for owner using the lane row's evidence
// as the fence (claim_owner/claim_token/claim_epoch). A different owner gets an
// HTTP-equivalent 409 result; the same owner is idempotent.
func (l *Ledger) ClaimLane(ctx context.Context, laneID, owner string) (ClaimLaneResult, error) {
	laneID = strings.TrimSpace(laneID)
	owner = strings.TrimSpace(owner)
	if laneID == "" || owner == "" {
		return ClaimLaneResult{}, fmt.Errorf("%w: lane_id and owner are required", ErrInvalid)
	}
	now := l.nowMS()
	var out ClaimLaneResult
	err := l.store.WithTx(ctx, func(tx *sql.Tx) error {
		x, found, err := loadLaneTx(ctx, tx, laneID)
		if err != nil {
			return err
		}
		if !found {
			return ErrNotFound
		}
		existingOwner, _ := x.Evidence["claim_owner"].(string)
		existingToken, _ := x.Evidence["claim_token"].(string)
		active := false
		if v, ok := x.Evidence["claim_active"].(bool); ok {
			active = v
		} else if existingOwner != "" {
			active = true
		}
		if active && existingOwner != "" && existingOwner != owner {
			out = ClaimLaneResult{
				HTTPStatus: 409, Status: "conflict", LaneID: laneID, Owner: owner,
				ClaimedBy: existingOwner, Error: "lane_already_claimed",
			}
			return nil
		}
		if active && existingOwner == owner && existingToken != "" {
			out = ClaimLaneResult{
				HTTPStatus: 200, Status: "claimed", LaneID: laneID, Owner: owner,
				ClaimToken: existingToken, Epoch: evidenceInt64(x.Evidence, "claim_epoch"),
			}
			return nil
		}
		if isTerminalLaneState(x.State) {
			out = ClaimLaneResult{
				HTTPStatus: 409, Status: "conflict", LaneID: laneID, Owner: owner,
				Error: "lane_terminal",
			}
			return nil
		}
		var raw [24]byte
		if _, err := rand.Read(raw[:]); err != nil {
			return fmt.Errorf("lanelledger: claim token: %w", err)
		}
		token := hex.EncodeToString(raw[:])
		epoch := evidenceInt64(x.Evidence, "claim_epoch") + 1
		x.Evidence = mergeMap(x.Evidence, map[string]any{
			"claim_owner": owner, "claim_token": token, "claim_status": "claimed",
			"claim_active": true, "claim_epoch": epoch, "claimed_at_ms": now,
		})
		if CanonicalState(x.State) == StateQueued && CanTransition(x.State, StateDispatching) {
			x.State = StateDispatching
			if x.DispatchedAt == 0 {
				x.DispatchedAt = now
			}
		}
		x.StateLabel = StateLabel(x.State)
		x.UpdatedAt = maxInt64(x.UpdatedAt, now)
		if err := updateLaneTx(ctx, tx, x); err != nil {
			return err
		}
		out = ClaimLaneResult{
			HTTPStatus: 200, Status: "claimed", LaneID: laneID, Owner: owner,
			ClaimToken: token, Epoch: epoch,
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return ClaimLaneResult{}, err
		}
		return ClaimLaneResult{}, err
	}
	return out, nil
}
