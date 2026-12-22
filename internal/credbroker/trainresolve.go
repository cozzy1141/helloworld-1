package credbroker

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"strings"

	_ "modernc.org/sqlite"
)

// ErrTrainNotFound is returned when the pipeline trains table has no row for
// the requested train_id. Callers convert it into a stable denial code.
var ErrTrainNotFound = errors.New("train not found")

// TrainRecord is the minimal self-verification view of a pipeline trains row.
// It is read-only: the broker never mutates pipeline tables.
type TrainRecord struct {
	TrainID  string
	ChangeID string
	Repo     string
	Branch   string
	HeadSHA  string
	State    string
}

// TrainLookup resolves one train_id from the pipeline trains table. It is a
// seam for fixtures; production uses DefaultTrainLookup over BRIDGE_DB.
type TrainLookup func(ctx context.Context, trainID string) (TrainRecord, error)

// DefaultTrainLookup reads the pipeline `trains` table opened read-only from
// BRIDGE_DB. Missing BRIDGE_DB or a missing/unreadable trains table fails with
// an error that mentions "trains" so callers deny closed and operators can
// distinguish "no trains wiring" from "unknown train_id".
func DefaultTrainLookup(getenv func(string) string) TrainLookup {
	return func(ctx context.Context, trainID string) (TrainRecord, error) {
		id := strings.TrimSpace(trainID)
		if id == "" {
			return TrainRecord{}, fmt.Errorf("trains lookup requires a non-empty train_id")
		}
		dbPath := strings.TrimSpace(getenv("BRIDGE_DB"))
		if dbPath == "" {
			return TrainRecord{}, fmt.Errorf("trains table lookup unavailable: BRIDGE_DB is unset")
		}
		if _, err := os.Stat(dbPath); err != nil {
			return TrainRecord{}, fmt.Errorf("trains table lookup unavailable: BRIDGE_DB missing: %w", err)
		}
		// Open the shared bridge.db strictly read-only: the broker is a reader
		// of the pipeline trains table and must never create or write the DB.
		db, err := sql.Open("sqlite", "file:"+dbPath+"?mode=ro")
		if err != nil {
			return TrainRecord{}, fmt.Errorf("trains table open failed: %w", err)
		}
		defer db.Close()
		var rec TrainRecord
		err = db.QueryRowContext(ctx,
			`SELECT train_id, change_id, repo, branch, head_sha, state FROM trains WHERE train_id = ?`,
			id,
		).Scan(&rec.TrainID, &rec.ChangeID, &rec.Repo, &rec.Branch, &rec.HeadSHA, &rec.State)
		if errors.Is(err, sql.ErrNoRows) {
			return TrainRecord{}, fmt.Errorf("%w: %s", ErrTrainNotFound, id)
		}
		if err != nil {
			return TrainRecord{}, fmt.Errorf("trains table lookup failed: %w", err)
		}
		return rec, nil
	}
}
