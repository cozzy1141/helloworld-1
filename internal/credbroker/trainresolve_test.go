package credbroker

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

func TestDefaultTrainLookupMissingDBFailsClosedWithoutCreating(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "absent", "bridge.db")
	lookup := DefaultTrainLookup(func(key string) string {
		if key == "BRIDGE_DB" {
			return missing
		}
		return ""
	})
	_, err := lookup(context.Background(), "train-1")
	if err == nil || !strings.Contains(err.Error(), "trains") {
		t.Fatalf("missing DB error must mention trains, got %v", err)
	}
	if _, statErr := os.Stat(missing); !os.IsNotExist(statErr) {
		t.Fatalf("read-only train lookup must not create bridge.db: statErr=%v", statErr)
	}
}

func TestDefaultTrainLookupReadsTrainsRowReadOnly(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "bridge.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE trains (
		train_id TEXT PRIMARY KEY,
		change_id TEXT NOT NULL,
		repo TEXT NOT NULL,
		branch TEXT NOT NULL,
		head_sha TEXT NOT NULL,
		state TEXT NOT NULL
	)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO trains(train_id, change_id, repo, branch, head_sha, state)
		VALUES ('train-1','chg-1','stickland1101/bridge','fix/demo','abcdef1234567','GREEN')`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatal(err)
	}

	lookup := DefaultTrainLookup(func(key string) string {
		if key == "BRIDGE_DB" {
			return dbPath
		}
		return ""
	})
	rec, err := lookup(context.Background(), "train-1")
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	if rec.TrainID != "train-1" || rec.Repo != "stickland1101/bridge" ||
		rec.Branch != "fix/demo" || rec.HeadSHA != "abcdef1234567" || rec.State != "GREEN" {
		t.Fatalf("unexpected train record: %+v", rec)
	}
	if _, err := lookup(context.Background(), "missing-train"); err == nil {
		t.Fatal("unknown train must fail closed")
	}
	after, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("read-only train lookup modified bridge.db bytes")
	}
}
