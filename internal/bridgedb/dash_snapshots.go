package bridgedb

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
)

const (
	// DashSnapshotsWriteEnv is the escape hatch for the dash_snapshots writer.
	// 0/false/no/off/disabled skips only the snapshot row; domain collection
	// (components/leases/sessions/events/telemetry) stays active.
	DashSnapshotsWriteEnv       = "BRIDGE_DASH_SNAPSHOTS_WRITE"
	DashSnapshotPayloadVersion  = 1
	MaxDashSnapshotPayloadBytes = 65536
	dashSnapshotSource          = "bridge"
)

// DashSnapshotDomain is the bounded run-summary for one observed domain.
// Present distinguishes an observed empty set from an unobserved domain.
type DashSnapshotDomain struct {
	Present     bool   `json:"present"`
	Rows        int    `json:"rows"`
	Revision    int64  `json:"revision,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

// DashSnapshotPayload is the safe, credential-free summary persisted in
// dash_snapshots.payload_json. It deliberately stores counts/watermarks only,
// never row bodies, session ids, resume tokens, or free-form config values.
type DashSnapshotPayload struct {
	Version      int                `json:"version"`
	ObservedAtMS int64              `json:"observed_at_ms"`
	Components   DashSnapshotDomain `json:"components"`
	Leases       DashSnapshotDomain `json:"leases"`
	Sessions     DashSnapshotDomain `json:"sessions"`
	Events       DashSnapshotDomain `json:"events"`
	Telemetry    DashSnapshotDomain `json:"telemetry"`
	Supply       DashSnapshotDomain `json:"supply"`
}

func dashSnapshotsWriteEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(DashSnapshotsWriteEnv))) {
	case "0", "false", "no", "off", "disabled":
		return false
	default:
		return true
	}
}

func dashSnapshotDomain(obs *SourceObservation) DashSnapshotDomain {
	if obs == nil {
		return DashSnapshotDomain{}
	}
	return DashSnapshotDomain{
		Present:     true,
		Rows:        obs.RowCount,
		Revision:    obs.Revision,
		Fingerprint: obs.Fingerprint,
	}
}

func (s *Store) writeDashSnapshotTx(ctx context.Context, tx *sql.Tx, snap DashSnapshot, res DashSyncResult, observedAtMS int64) error {
	telemetryRows := 0
	if res.Telemetry != nil {
		telemetryRows = res.Telemetry.LeaseLifecycleRows + res.Telemetry.ReplenishRows
	}
	payload := DashSnapshotPayload{
		Version:      DashSnapshotPayloadVersion,
		ObservedAtMS: observedAtMS,
		Components:   dashSnapshotDomain(res.Components),
		Leases:       dashSnapshotDomain(res.Leases),
		Sessions:     dashSnapshotDomain(res.Sessions),
		Events:       dashSnapshotDomain(res.Events),
		Telemetry:    DashSnapshotDomain{Present: snap.TelemetryPresent, Rows: telemetryRows},
		Supply:       DashSnapshotDomain{Present: snap.Supply != nil},
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("bridgedb: marshal dash_snapshot payload: %w", err)
	}
	if len(raw) > MaxDashSnapshotPayloadBytes {
		return fmt.Errorf("%w: dash_snapshot payload %d bytes exceeds %d", ErrInvalid, len(raw), MaxDashSnapshotPayloadBytes)
	}
	// Change-only write (storage-db-backup 20261224): rev is the content
	// fingerprint with observed_at_ms excluded, so a collect round whose
	// domain watermarks are unchanged heartbeats the latest row in place
	// (collected_at/created_at/payload advance, zero new rows) instead of
	// appending 8640 rows/day. supplyread freshness keys on
	// MAX(collected_at), which the heartbeat keeps current, so its stale
	// semantics are unchanged. Legacy rows carry rev=sha(full payload) and
	// never match a fingerprint, so the first collect after deploy inserts
	// one row and then stabilizes.
	// Revision is a per-collect counter (setSourceObservationTx bumps it
	// unconditionally), not content identity, so it is excluded too;
	// present+rows+domain fingerprint carry the waterline.
	fingerprintPayload := payload
	fingerprintPayload.ObservedAtMS = 0
	fingerprintPayload.Components.Revision = 0
	fingerprintPayload.Leases.Revision = 0
	fingerprintPayload.Sessions.Revision = 0
	fingerprintPayload.Events.Revision = 0
	fingerprintPayload.Telemetry.Revision = 0
	fingerprintPayload.Supply.Revision = 0
	fingerprintRaw, err := json.Marshal(fingerprintPayload)
	if err != nil {
		return fmt.Errorf("bridgedb: marshal dash_snapshot fingerprint: %w", err)
	}
	sum := sha256.Sum256(fingerprintRaw)
	rev := hex.EncodeToString(sum[:])
	instanceID := strings.TrimSpace(s.instanceID)
	if instanceID == "" {
		instanceID = "bridge"
	}
	createdAtMS := s.nowMS()
	if createdAtMS <= 0 {
		createdAtMS = observedAtMS
	}
	var latestID, latestRev string
	err = tx.QueryRowContext(ctx, `SELECT snapshot_id, rev FROM dash_snapshots
		WHERE source=?
		ORDER BY collected_at DESC, created_at DESC, snapshot_id DESC
		LIMIT 1`, dashSnapshotSource).Scan(&latestID, &latestRev)
	switch {
	case err == nil && latestRev == rev:
		if _, err := tx.ExecContext(ctx, `UPDATE dash_snapshots
			SET collected_at=?, instance_id=?, payload_json=?, created_at=?
			WHERE snapshot_id=?`,
			observedAtMS, instanceID, string(raw), createdAtMS, latestID); err != nil {
			return fmt.Errorf("bridgedb: heartbeat dash_snapshot: %w", err)
		}
		return nil
	case err != nil && !errors.Is(err, sql.ErrNoRows):
		return fmt.Errorf("bridgedb: read latest dash_snapshot: %w", err)
	}
	snapshotID := StableID("dash_snapshot", fmt.Sprintf("%s:%d", dashSnapshotSource, observedAtMS))
	_, err = tx.ExecContext(ctx, `INSERT INTO dash_snapshots
		(snapshot_id,collected_at,source,instance_id,rev,payload_json,created_at)
		VALUES (?,?,?,?,?,?,?)
		ON CONFLICT(snapshot_id) DO UPDATE SET
			collected_at=excluded.collected_at,
			source=excluded.source,
			instance_id=excluded.instance_id,
			rev=excluded.rev,
			payload_json=excluded.payload_json,
			created_at=excluded.created_at`,
		snapshotID, observedAtMS, dashSnapshotSource, instanceID, rev, string(raw), createdAtMS)
	if err != nil {
		return fmt.Errorf("bridgedb: write dash_snapshot: %w", err)
	}
	return nil
}
