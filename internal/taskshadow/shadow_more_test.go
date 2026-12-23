package taskshadow

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeTemp(t *testing.T, name, body string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestLoadRecordsPlanText(t *testing.T) {
	plan := writeTemp(t, "plan.md", "# Bridge Task Plan (DB export)\n\n"+
		"- [ ] title one — state=running task_id=t1 epoch=2 attempts=1 owner=o1\n"+
		"- [x] title two — state=done task_id=t2 epoch=0\n"+
		"noise line\n")
	recs, err := LoadRecords(plan)
	if err != nil {
		t.Fatal(err)
	}
	if len(recs) != 2 || recs[0].TaskID != "t1" || recs[0].Attempts == nil || *recs[0].Attempts != 1 {
		t.Fatalf("recs = %+v", recs)
	}
	if recs[1].Attempts != nil {
		t.Fatalf("missing attempts must stay nil, got %+v", recs[1])
	}
}

func TestLoadRecordsEmptyFileIsError(t *testing.T) {
	if _, err := LoadRecords(writeTemp(t, "empty.txt", " \n")); err == nil {
		t.Fatal("empty file must be an error, not a zero")
	}
}

func TestDiffStaleAndMissingBothSides(t *testing.T) {
	tid := "t1"
	state := "running"
	attempts := int64(1)
	epoch := int64(1)
	old := int64(10)
	updated := int64(20)
	plan := []Record{{TaskID: tid, State: state, Attempts: &attempts, Epoch: &epoch, UpdatedAt: &updated}}
	db := []Record{{TaskID: tid, State: state, Attempts: &attempts, Epoch: &epoch, ObservedAt: &old}}
	rep := Diff(plan, db)
	if rep.Stale != 1 || rep.Match != 0 || rep.OK {
		t.Fatalf("stale report = %+v", rep)
	}
	// Missing on both sides is still UNKNOWN: absence is not agreement.
	plan = []Record{{TaskID: tid, State: state}}
	db = []Record{{TaskID: tid, State: state}}
	rep = Diff(plan, db)
	if rep.Unknown != 1 || rep.Match != 0 || rep.OK {
		t.Fatalf("missing-both report = %+v", rep)
	}
}

func TestDiffDeterministicRows(t *testing.T) {
	e := int64(0)
	a := int64(0)
	plan := []Record{
		{TaskID: "b", State: "queued", Attempts: &a, Epoch: &e},
		{TaskID: "a", State: "queued", Attempts: &a, Epoch: &e},
	}
	db := []Record{
		{TaskID: "a", State: "queued", Attempts: &a, Epoch: &e},
		{TaskID: "b", State: "queued", Attempts: &a, Epoch: &e},
	}
	rep := Diff(plan, db)
	if len(rep.Rows) != 2 || rep.Rows[0].TaskID != "a" || rep.Rows[1].TaskID != "b" {
		t.Fatalf("rows not sorted: %+v", rep.Rows)
	}
}

func TestFormatText(t *testing.T) {
	rep := Diff([]Record{{TaskID: "t1", State: "queued"}}, nil)
	text := FormatText(rep)
	for _, want := range []string{"shadow diff:", "unknown=1", "UNKNOWN", "t1"} {
		if !strings.Contains(text, want) {
			t.Fatalf("FormatText missing %q:\n%s", want, text)
		}
	}
}
