package bridgedb

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// TestSchemaVerifyScriptDerivesLayerAssertions is the fail-first fixture for
// the schema-verify script's v14 layer assertion F1: layer presence and
// rollback drops must be derived from the binary's schema manifest rather than
// hardcoded to one numeric layer (13/14/15/...).
func TestSchemaVerifyScriptDerivesLayerAssertionsF1PullForward(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	scriptPath := filepath.Join(filepath.Dir(file), "..", "..", "scripts", "verify-schema-v12-rollback-20261221.sh")
	raw, err := os.ReadFile(scriptPath)
	if err != nil {
		t.Fatalf("read schema verify script: %v", err)
	}
	body := string(raw)
	for _, forbidden := range []string{
		"target < 14",
		"target < 13",
		"target < 12",
		"if cur >= 14",
		`("changes","trains","pipeline_events")`,
		"CURRENT_SCHEMA=13",
		"CURRENT_SCHEMA=14",
	} {
		if strings.Contains(body, forbidden) {
			t.Errorf("schema verify script still hardcodes layer assertion %q; derive it from the schema manifest", forbidden)
		}
	}
	for _, required := range []string{"bridge-schema", "manifest"} {
		if !strings.Contains(body, required) {
			t.Errorf("schema verify script does not derive assertions from schema %s", required)
		}
	}
}

// TestSchemaManifestRegistersV14Layer pins the v14/v15 registry projection the
// script consumes: timestamp layers get derived compatibility versions above
// the frozen legacy high-water, with their tables and indexes attached by
// migration identity rather than by a hand-maintained numeric layer list.
func TestSchemaManifestRegistersV14Layer(t *testing.T) {
	manifest := SchemaManifestSnapshot()
	if manifest.CurrentVersion != CurrentSchemaVersion {
		t.Fatalf("manifest current=%d, CurrentSchemaVersion=%d", manifest.CurrentVersion, CurrentSchemaVersion)
	}
	if manifest.LegacyHighWater != 13 {
		t.Fatalf("manifest legacy high-water=%d, want 13", manifest.LegacyHighWater)
	}

	byIdentity := map[string]SchemaMigrationInfo{}
	previous := 0
	for _, m := range manifest.Migrations {
		if m.Version <= previous {
			t.Fatalf("manifest version=%d after %d for %s: versions must be strictly increasing", m.Version, previous, m.Identity)
		}
		previous = m.Version
		byIdentity[m.Identity] = m
	}

	v14, ok := byIdentity["20261221214736_pipeline_tables"]
	if !ok {
		t.Fatal("manifest missing 20261221214736_pipeline_tables")
	}
	if v14.Version != pipelineTablesSchemaVersion || !v14.Timestamp {
		t.Fatalf("pipeline layer=%+v, want derived version %d timestamp", v14, pipelineTablesSchemaVersion)
	}
	for _, table := range []string{"changes", "trains", "pipeline_events"} {
		if !containsString(v14.Tables, table) {
			t.Errorf("pipeline layer missing table %s: %v", table, v14.Tables)
		}
	}
	for _, index := range []string{"idx_changes_lane", "idx_trains_change", "idx_pipeline_events_kind_created"} {
		if !containsString(v14.Indexes, index) {
			t.Errorf("pipeline layer missing index %s: %v", index, v14.Indexes)
		}
	}

	trainChanges, ok := byIdentity["20261222072121_train_changes"]
	if !ok {
		t.Fatal("manifest missing 20261222072121_train_changes")
	}
	trainChangesDerived, ok := SchemaVersionForMigration("20261222072121_train_changes")
	if !ok {
		t.Fatal("registry missing derived version for 20261222072121_train_changes")
	}
	if trainChanges.Version != trainChangesDerived || !containsString(trainChanges.Tables, "train_changes") {
		t.Fatalf("train_changes layer=%+v, want manifest-derived version %d with train_changes table", trainChanges, trainChangesDerived)
	}
	if len(trainChanges.Indexes) == 0 {
		t.Fatalf("train_changes layer=%+v has no verification indexes", trainChanges)
	}
}

// TestSchemaManifestMatchesFreshExecutorLedger verifies the derived manifest
// against the ledger the real executor writes on a fresh database. Every
// compatibility version and identity in the manifest must be exactly what
// Open/migrate records in schema_migrations, otherwise script assertions
// derived from the manifest would describe a shape the executor never applies.
func TestSchemaManifestMatchesFreshExecutorLedger(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, Options{
		Path:       filepath.Join(t.TempDir(), "manifest-ledger.db"),
		Role:       "manifest-ledger-test",
		NoRegister: true,
	})
	if err != nil {
		t.Fatalf("open fresh db: %v", err)
	}
	applied, err := st.AppliedMigrations(ctx)
	if err != nil {
		_ = st.Close()
		t.Fatalf("read applied migrations: %v", err)
	}
	_ = st.Close()

	manifest := SchemaManifestSnapshot()
	if manifest.CurrentVersion != CurrentSchemaVersion {
		t.Fatalf("manifest current=%d, CurrentSchemaVersion=%d", manifest.CurrentVersion, CurrentSchemaVersion)
	}
	if len(applied) != len(manifest.Migrations) {
		t.Fatalf("executor applied %d migrations, manifest has %d", len(applied), len(manifest.Migrations))
	}
	byVersion := map[int]SchemaMigrationInfo{}
	for _, m := range manifest.Migrations {
		if _, dup := byVersion[m.Version]; dup {
			t.Fatalf("manifest has duplicate version %d", m.Version)
		}
		byVersion[m.Version] = m
	}
	for _, row := range applied {
		m, ok := byVersion[int(row.Version)]
		if !ok {
			t.Errorf("executor ledger version %d (%s) is absent from manifest", row.Version, row.ID)
			continue
		}
		if m.Legacy {
			wantID := LegacyMigrationID(int(row.Version))
			if row.ID != wantID || row.Name != m.Name {
				t.Errorf("legacy version %d ledger=(id=%s name=%s) manifest=(id=%s name=%s)",
					row.Version, row.ID, row.Name, wantID, m.Name)
			}
			continue
		}
		if row.ID != m.Identity || row.Name != m.Identity {
			t.Errorf("timestamp version %d ledger=(id=%s name=%s) manifest identity=%s",
				row.Version, row.ID, row.Name, m.Identity)
		}
	}
}

func containsString(list []string, want string) bool {
	for _, got := range list {
		if got == want {
			return true
		}
	}
	return false
}
