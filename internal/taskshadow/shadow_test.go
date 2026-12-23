package taskshadow

import (
	"path/filepath"
	"testing"
)

func mustLoad(t *testing.T, name string) []Record {
	t.Helper()
	recs, err := LoadRecords(filepath.Join("testdata", name))
	if err != nil {
		t.Fatalf("LoadRecords(%s): %v", name, err)
	}
	return recs
}

func rowFor(r Report, id string) *Row {
	for i := range r.Rows {
		if r.Rows[i].TaskID == id {
			return &r.Rows[i]
		}
	}
	return nil
}

// Fail-first fixture: the diff gap is asserted before Diff exists.
func TestShadowDiffFixture(t *testing.T) {
	plan := mustLoad(t, "plan.json")
	db := mustLoad(t, "observations.json")
	rep := Diff(plan, db)

	if rep.Match != 2 {
		t.Errorf("match = %d, want 2", rep.Match)
	}
	if rep.OnlyInPlan != 1 {
		t.Errorf("only_in_plan = %d, want 1", rep.OnlyInPlan)
	}
	if rep.OnlyInDB != 1 {
		t.Errorf("only_in_db = %d, want 1", rep.OnlyInDB)
	}
	if rep.StateMismatch != 1 {
		t.Errorf("state_mismatch = %d, want 1", rep.StateMismatch)
	}
	if rep.Unknown != 3 {
		t.Errorf("unknown = %d, want 3 (missing attempts, missing epoch, duplicate id)", rep.Unknown)
	}
	if rep.OK {
		t.Error("ok = true, want false with diff/unknown rows")
	}
	if got, want := len(rep.Rows), 8; got != want {
		t.Fatalf("rows = %d, want %d", got, want)
	}

	for id, class := range map[string]Class{
		"t-match":            Match,
		"t-zero":             Match,
		"t-only-plan":        OnlyInPlan,
		"t-only-db":          OnlyInDB,
		"t-mismatch":         StateMismatch,
		"t-missing-attempts": Unknown,
		"t-missing-epoch":    Unknown,
		"t-dup":              Unknown,
	} {
		row := rowFor(rep, id)
		if row == nil {
			t.Errorf("%s: row missing", id)
			continue
		}
		if row.Class != class {
			t.Errorf("%s: class = %s, want %s", id, row.Class, class)
		}
	}
}

// An explicit empty export is a real zero; a missing input is an error.
func TestShadowDiffEmptyIsExplicitZero(t *testing.T) {
	empty := mustLoad(t, "empty.json")
	rep := Diff(empty, empty)
	if !rep.OK {
		t.Errorf("ok = false for two explicit empty sides: %+v", rep)
	}
	if rep.Match+rep.OnlyInPlan+rep.OnlyInDB+rep.StateMismatch+rep.Unknown != 0 {
		t.Errorf("counts not zero: %+v", rep)
	}
}

func TestLoadRecordsMissingInputIsError(t *testing.T) {
	if _, err := LoadRecords(filepath.Join("testdata", "does-not-exist.json")); err == nil {
		t.Fatal("missing input returned no error; missing must not read as zero")
	}
}
