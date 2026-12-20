package bridgedb

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

// TestSchemaV9MigrationAndRollbackOrder freezes the forward/rollback contract
// for supply-watermark schema v9. The migration is additive: a v8 database
// keeps its existing data and gains only the two supply tables. Rolling back a
// binary alone is not supported while schema_migrations still says 9 (older
// binaries degrade schema_newer by design); with writers stopped, an operator
// drops the v9 tables and deletes row 9 (or restores the pre-v9 backup), checks
// MAX(version)=8, then starts the old binary. Re-applying v9 later is clean
// because older migration checksums stay byte-identical.
func TestSchemaV9MigrationAndRollbackOrder(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")

	db, err := sql.Open("sqlite", sqliteDSN(path, false))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(schemaMigrationsSQL); err != nil {
		t.Fatal(err)
	}
	if len(migrations) < supplyWatermarkSchemaVersion {
		t.Fatalf("migrations=%d, need v9", len(migrations))
	}
	for _, m := range migrations[:supplyWatermarkSchemaVersion-1] {
		sum := fmt.Sprintf("%x", sha256.Sum256([]byte(m.SQL)))
		if _, err := db.Exec(m.SQL); err != nil {
			t.Fatalf("seed v%d (%s): %v", m.Version, m.Name, err)
		}
		if _, err := db.Exec(`INSERT INTO schema_migrations(version,name,checksum,applied_at,applied_by)
			VALUES(?,?,?,1,'v8-fixture')`, m.Version, m.Name, sum); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO source_observations(source,revision,observed_at_ms,row_count,fingerprint)
		VALUES('components',7,1234,4,?)`, fmt.Sprintf("%064x", 1)); err != nil {
		t.Fatal(err)
	}
	var version int
	if err := db.QueryRow(`SELECT MAX(version) FROM schema_migrations`).Scan(&version); err != nil || version != 8 {
		t.Fatalf("v8 fixture version=%d err=%v", version, err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	store, err := Open(ctx, Options{Path: path, NoRegister: true})
	if err != nil {
		t.Fatalf("v8 -> v9 open: %v", err)
	}
	if h := store.Health(ctx); h.Status != "ok" || h.SchemaVersion != 9 || h.BinarySchemaVersion != 9 {
		t.Fatalf("v9 health=%+v", h)
	}
	var checksum, name string
	if err := store.db.QueryRow(`SELECT name,checksum FROM schema_migrations WHERE version=9`).Scan(&name, &checksum); err != nil {
		t.Fatal(err)
	}
	wantSum := fmt.Sprintf("%x", sha256.Sum256([]byte(schemaV9)))
	if name != "pool_supply_watermark" || checksum != wantSum {
		t.Fatalf("v9 ledger name=%q checksum=%q want %q", name, checksum, wantSum)
	}
	var preserved int64
	if err := store.db.QueryRow(`SELECT observed_at_ms FROM source_observations WHERE source='components'`).Scan(&preserved); err != nil || preserved != 1234 {
		t.Fatalf("v8 row lost across v9 migration: observed=%d err=%v", preserved, err)
	}
	if _, err := store.RecordSupplyWatermark(ctx, SupplyWatermarkInput{
		ObservedAtMS: time.UnixMilli(2000).UnixMilli(),
		Policy:       DefaultSupplyPolicy(),
	}); err != nil {
		t.Fatalf("record v9 watermark: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	// Supported rollback order: stop all writers, drop the additive v9 tables
	// and delete only migration row 9 (or restore the v8 backup), verify the
	// schema is exactly v8, and only then run the older binary.
	db, err = sql.Open("sqlite", sqliteDSN(path, false))
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`DROP TABLE supply_alerts`,
		`DROP TABLE pool_watermark`,
		`DELETE FROM schema_migrations WHERE version=9`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatalf("rollback %q: %v", q, err)
		}
	}
	if err := db.QueryRow(`SELECT MAX(version) FROM schema_migrations`).Scan(&version); err != nil || version != 8 {
		t.Fatalf("rolled-back ledger version=%d err=%v want 8", version, err)
	}
	var remaining int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('pool_watermark','supply_alerts')`).Scan(&remaining); err != nil || remaining != 0 {
		t.Fatalf("rolled-back v9 tables remaining=%d err=%v", remaining, err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	// Forward migration after rollback must re-apply v9 without checksum drift
	// and preserve the v8 data.
	again, err := Open(ctx, Options{Path: path, NoRegister: true})
	if err != nil {
		t.Fatalf("v8 -> v9 reapply: %v", err)
	}
	defer again.Close()
	if h := again.Health(ctx); h.Status != "ok" || h.SchemaVersion != 9 {
		t.Fatalf("reapplied health=%+v", h)
	}
	if err := again.db.QueryRow(`SELECT observed_at_ms FROM source_observations WHERE source='components'`).Scan(&preserved); err != nil || preserved != 1234 {
		t.Fatalf("v8 row lost across rollback/reapply: observed=%d err=%v", preserved, err)
	}
	var applied int
	if err := again.db.QueryRow(`SELECT COUNT(*) FROM schema_migrations`).Scan(&applied); err != nil || applied != 9 {
		t.Fatalf("reapplied migrations=%d err=%v want 9", applied, err)
	}
}
