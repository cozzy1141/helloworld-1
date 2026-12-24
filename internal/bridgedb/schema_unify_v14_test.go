package bridgedb

import (
	"context"
	"path/filepath"
	"testing"
)

// TestPartialTimestampLedgerReadOnlyCollision is the fail-first fixture for
// the schema-v14 collision class: two branches each allocate compatibility
// version 14 to a different timestamp migration. A database produced by any
// one of those branches must still open read-only under the merged registry;
// verification is gated by the applied migration identities, never by a
// hardcoded numeric layer or by requiring every registered timestamp row.
func TestPartialTimestampLedgerReadOnlyCollision(t *testing.T) {
	ctx := context.Background()
	full := append([]migration(nil), migrations...)
	legacy := legacyRegistryCopy()

	var timestamps []migration
	for _, m := range full {
		if m.ID != "" {
			timestamps = append(timestamps, m)
		}
	}
	if len(timestamps) < 2 {
		t.Fatalf("need at least two timestamp migrations to model v14 collision, got %d", len(timestamps))
	}

	for _, seed := range timestamps {
		seed := seed
		t.Run(seed.ID, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "partial-"+seed.Name+".db")

			// Before the merge: a branch binary has only legacy + this one
			// timestamp migration. It allocates compatibility version 14.
			// A branch binary also carries every earlier timestamp migration;
		// later ones (e.g. b1 fields) depend on tables they create.
		seedRegistry := append([]migration(nil), legacy...)
		for _, m := range timestamps {
			if m.ID <= seed.ID {
				seedRegistry = append(seedRegistry, m)
			}
		}
		setMigrationRegistry(t, seedRegistry)
			branch, err := Open(ctx, Options{Path: path, NoRegister: true})
			if err != nil {
				t.Fatalf("seed branch open %s: %v", seed.ID, err)
			}
			if ids := ledgerIDs(t, branch.db); ids[seed.ID] == 0 {
				t.Fatalf("branch ledger missing %s: %v", seed.ID, ids)
			}
			if err := branch.Close(); err != nil {
				t.Fatal(err)
			}

			// After the merge: the unified registry knows every timestamp
			// migration. Read-only open must verify only the applied identities.
			setMigrationRegistry(t, full)
			ro, err := Open(ctx, Options{Path: path, NoRegister: true, ReadOnly: true})
			if err != nil {
				t.Fatalf("read-only open partial branch %s: %v", seed.ID, err)
			}
			h := ro.Health(ctx)
			if h.Status != "ok" || h.DegradedReason != "" {
				_ = ro.Close()
				t.Fatalf("partial branch %s health=%+v want ok", seed.ID, h)
			}
			if err := ro.Close(); err != nil {
				t.Fatal(err)
			}

			// Write open heals the pending identities without ever reusing a
			// ledger compatibility version.
			healed, err := Open(ctx, Options{Path: path, NoRegister: true})
			if err != nil {
				t.Fatalf("heal open partial branch %s: %v", seed.ID, err)
			}
			defer healed.Close()
			ids := ledgerIDs(t, healed.db)
			if len(ids) != len(full) {
				t.Fatalf("healed applied=%d want %d: %v", len(ids), len(full), ids)
			}
			seenVersion := map[int64]string{}
			for id, version := range ids {
				if prev, dup := seenVersion[version]; dup {
					t.Fatalf("duplicate compatibility version %d for %s and %s", version, prev, id)
				}
				seenVersion[version] = id
			}
			if h := healed.Health(ctx); h.Status != "ok" || h.SchemaVersion != CurrentSchemaVersion {
				t.Fatalf("healed health=%+v want schema %d", h, CurrentSchemaVersion)
			}
		})
	}
}

// TestExistingBetaTimestampVersionsHealWithoutCollision seeds a database using
// the compatibility versions beta already recorded (pipeline=14, train=15)
// even though the current merged registry derives those same identities at
// their chronological slots. Read-only open must accept the applied set and a
// write open must add the missing identities without reusing versions 14/15.
func TestExistingBetaTimestampVersionsHealWithoutCollision(t *testing.T) {
	ctx := context.Background()
	full := append([]migration(nil), migrations...)
	legacy := legacyRegistryCopy()
	var pipeline, train migration
	for _, m := range full {
		switch m.ID {
		case "20261221214736_pipeline_tables":
			pipeline = m
		case "20261222072121_train_changes":
			train = m
		}
	}
	if pipeline.ID == "" || train.ID == "" {
		t.Fatalf("expected pipeline/train timestamp migrations in registry")
	}
	path := filepath.Join(t.TempDir(), "beta-v15.db")
	setMigrationRegistry(t, append(append(append([]migration(nil), legacy...), pipeline), train))
	seed, err := Open(ctx, Options{Path: path, NoRegister: true})
	if err != nil {
		t.Fatalf("seed beta v15 open: %v", err)
	}
	if err := seed.Close(); err != nil {
		t.Fatal(err)
	}

	setMigrationRegistry(t, full)
	ro, err := Open(ctx, Options{Path: path, NoRegister: true, ReadOnly: true})
	if err != nil {
		t.Fatalf("read-only open beta v15: %v", err)
	}
	if h := ro.Health(ctx); h.Status != "ok" || h.DegradedReason != "" {
		_ = ro.Close()
		t.Fatalf("beta v15 read-only health=%+v want ok", h)
	}
	if err := ro.Close(); err != nil {
		t.Fatal(err)
	}

	healed, err := Open(ctx, Options{Path: path, NoRegister: true})
	if err != nil {
		t.Fatalf("heal beta v15 open: %v", err)
	}
	defer healed.Close()
	ids := ledgerIDs(t, healed.db)
	if ids[pipeline.ID] != 14 || ids[train.ID] != 15 {
		t.Fatalf("existing beta versions changed: pipeline=%d train=%d", ids[pipeline.ID], ids[train.ID])
	}
	if len(ids) != len(full) {
		t.Fatalf("healed applied=%d want %d: %v", len(ids), len(full), ids)
	}
	seenVersion := map[int64]string{}
	for id, version := range ids {
		if prev, dup := seenVersion[version]; dup {
			t.Fatalf("duplicate compatibility version %d for %s and %s", version, prev, id)
		}
		seenVersion[version] = id
	}
	if h := healed.Health(ctx); h.Status != "ok" || h.SchemaVersion != CurrentSchemaVersion {
		t.Fatalf("healed beta v15 health=%+v want schema %d", h, CurrentSchemaVersion)
	}
}

// TestCurrentSchemaVersionDerivedFromRegistry is the fail-first fixture for
// the hardcoded high-water. Adding a timestamp migration to the registry must
// move CurrentSchemaVersion without editing a separate numeric constant.
func TestCurrentSchemaVersionDerivedFromRegistry(t *testing.T) {
	base := append([]migration(nil), migrations...)
	extra := testTimestampMigration("20261222100000_derivation_fixture", `CREATE TABLE derivation_fixture(x INTEGER);`)
	setMigrationRegistry(t, append(base, extra))

	maxLegacy := 0
	timestampCount := 0
	for _, m := range migrations {
		if m.ID != "" {
			timestampCount++
			continue
		}
		if m.Version > maxLegacy {
			maxLegacy = m.Version
		}
	}
	want := maxLegacy + timestampCount
	if CurrentSchemaVersion != want {
		t.Fatalf("CurrentSchemaVersion=%d, want derived registry high-water %d", CurrentSchemaVersion, want)
	}
}
