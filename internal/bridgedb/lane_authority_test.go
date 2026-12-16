package bridgedb

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

func TestLaneAuthorityMigrationAndAdmission(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	// Build a v3 database with migration checksums and no authority column.
	db, err := sql.Open("sqlite", sqliteDSN(path, false))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(schemaMigrationsSQL); err != nil {
		t.Fatal(err)
	}
	for _, m := range migrations {
		if m.Version > 3 {
			break
		}
		if _, err := db.Exec(m.SQL); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO schema_migrations(version,name,checksum,applied_at)
			VALUES(?,?,?,1)`, m.Version, m.Name, fmt.Sprintf("%x", sha256.Sum256([]byte(m.SQL)))); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO lane_queue(ticket_id,dispatch_id,priority,state,epoch,claim_token_hash,lease_expires_at,enqueued_at,updated_at)
		VALUES('old-q','old-queued',100,'queued',0,'',0,1000,1000),
		      ('old-g','old-granted',200,'granted',2,?,999999,1000,2000)`, tokenHash("old-token")); err != nil {
		t.Fatal(err)
	}

	ro, err := Open(ctx, Options{Path: path, ReadOnly: true, NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	rows, err := ro.QueryLaneQueue(ctx, LaneQueueQuery{})
	if err != nil || len(rows) != 2 || rows[0].Authority != LaneAuthorityUnclassified {
		t.Fatalf("v3 read: %+v err=%v", rows, err)
	}
	oldGrant, err := ro.GetLaneTicket(ctx, "old-granted")
	if err != nil || oldGrant.Epoch != 2 || oldGrant.Authority != LaneAuthorityUnclassified || oldGrant.ClaimToken != "" {
		t.Fatalf("v3 grant: %+v err=%v", oldGrant, err)
	}
	var version int
	if err := db.QueryRow(`SELECT MAX(version) FROM schema_migrations`).Scan(&version); err != nil || version != 3 {
		t.Fatalf("after read-only open version=%d err=%v", version, err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	now := time.UnixMilli(3000)
	s, err := Open(ctx, Options{Path: path, NoRegister: true, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.db.QueryRow(`SELECT MAX(version) FROM schema_migrations`).Scan(&version); err != nil || version != 4 {
		t.Fatalf("after migration version=%d err=%v", version, err)
	}
	if got, err := s.GetLaneTicket(ctx, "old-g"); err != nil || got != oldGrant {
		t.Fatalf("v4 unclassified = %+v err=%v want %+v", got, err, oldGrant)
	}
	mirrorQ := LaneTicket{TicketID: "mq", DispatchID: "mirror-q", Priority: 300, State: "queued", UpdatedAt: 1000, Authority: LaneAuthorityNative}
	if got, err := s.UpsertLaneTicket(ctx, mirrorQ); err != nil || got.Authority != LaneAuthorityLegacyMirror {
		t.Fatalf("imported queue = %+v err=%v", got, err)
	}
	mirrorG := LaneTicket{TicketID: "mg", DispatchID: "mirror-g", State: "granted", Epoch: 2, ClaimToken: "mirror-token", LeaseExpiresAt: 999999}
	if _, err := s.UpsertLaneTicket(ctx, mirrorG); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ClaimLane(ctx, "worker", time.Minute); !errors.Is(err, ErrNoTicket) {
		t.Fatalf("non-native rows claimable: %v", err)
	}
	for _, tc := range []struct{ id, token string }{{"old-g", "old-token"}, {"mg", "mirror-token"}} {
		if err := s.HeartbeatLaneFenced(ctx, tc.id, tc.token, 2, time.Minute); !errors.Is(err, ErrConflict) {
			t.Errorf("non-native %s heartbeat: %v", tc.id, err)
		}
		if err := s.CompleteLaneFenced(ctx, tc.id, tc.token, 2, "completed", ""); !errors.Is(err, ErrConflict) {
			t.Errorf("non-native %s completion: %v", tc.id, err)
		}
	}
	for _, id := range []string{"old-queued", "mirror-q"} {
		if _, _, err := s.EnqueueLane(ctx, LaneEnqueueInput{DispatchID: id}); !errors.Is(err, ErrConflict) {
			t.Errorf("non-native %s enqueue dedup: %v", id, err)
		}
	}

	native, dedup, err := s.EnqueueLane(ctx, LaneEnqueueInput{DispatchID: "native", TicketID: "native-t"})
	if err != nil || dedup || native.Authority != LaneAuthorityNative {
		t.Fatalf("enqueue native = %+v dedup=%v err=%v", native, dedup, err)
	}
	claim, err := s.ClaimLane(ctx, "native-worker", time.Minute)
	if err != nil || claim.TicketID != native.TicketID || claim.Epoch != 1 || claim.ClaimToken == "" {
		t.Fatalf("claim = %+v err=%v", claim, err)
	}
	for _, row := range []LaneTicket{
		{TicketID: oldGrant.TicketID, DispatchID: oldGrant.DispatchID},
		{TicketID: claim.TicketID, DispatchID: claim.DispatchID},
		{TicketID: mirrorQ.TicketID, DispatchID: "different-dispatch"},
		{TicketID: "different-ticket", DispatchID: claim.DispatchID},
	} {
		row.State, row.Epoch, row.UpdatedAt = "completed", 100, 10000
		if _, err := s.UpsertLaneTicket(ctx, row); !errors.Is(err, ErrConflict) {
			t.Errorf("import conflict (%s/%s): %v", row.TicketID, row.DispatchID, err)
		}
	}
	if got, err := s.GetLaneTicket(ctx, oldGrant.TicketID); err != nil || got != oldGrant {
		t.Fatalf("unclassified row changed = %+v err=%v", got, err)
	}
	if err := s.HeartbeatLaneFenced(ctx, claim.TicketID, "wrong-token", claim.Epoch, time.Minute); !errors.Is(err, ErrConflict) {
		t.Fatalf("incorrect token accepted: %v", err)
	}
	now = time.UnixMilli(claim.LeaseExpiresAt - 1)
	if err := s.HeartbeatLaneFenced(ctx, claim.TicketID, claim.ClaimToken, claim.Epoch, time.Minute); err != nil {
		t.Fatalf("live heartbeat: %v", err)
	}
	now = now.Add(time.Minute)
	if err := s.HeartbeatLaneFenced(ctx, claim.TicketID, claim.ClaimToken, claim.Epoch, time.Minute); !errors.Is(err, ErrConflict) {
		t.Fatalf("heartbeat at expiry revived lease: %v", err)
	}
	if got, err := s.GetLaneTicket(ctx, claim.TicketID); err != nil || got.State != "granted" ||
		got.Epoch != claim.Epoch || got.OwnerInstanceID != "native-worker" || got.ClaimToken != "" || got.LeaseExpiresAt != now.UnixMilli() {
		t.Fatalf("native row changed or token leaked = %+v err=%v", got, err)
	}
}
