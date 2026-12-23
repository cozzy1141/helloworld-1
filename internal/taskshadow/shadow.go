// Package taskshadow computes a read-only reconciliation diff between the
// PLAN/ledger running list and the DB task side.  It is a pure function plus
// input parsing: no table, no trigger and no write path.
package taskshadow

import "fmt"

// Record is one side of the diff.  Attempts/Epoch are pointers so a missing
// field stays distinguishable from an explicit zero.
type Record struct {
	TaskID   string `json:"task_id"`
	State    string `json:"state"`
	Attempts *int64 `json:"attempts,omitempty"`
	Epoch    *int64 `json:"epoch,omitempty"`
}

// Class is the machine-readable disposition of one task id.
type Class string

const (
	Match         Class = "MATCH"
	StateMismatch Class = "STATE_MISMATCH"
	OnlyInPlan    Class = "ONLY_IN_PLAN"
	OnlyInDB      Class = "ONLY_IN_DB"
	Unknown       Class = "UNKNOWN"
)

// Row is one reconciled task id (or one unusable input record).
type Row struct {
	TaskID string   `json:"task_id"`
	Class  Class    `json:"class"`
	Reason string   `json:"reason"`
	Fields []string `json:"fields,omitempty"`
	Plan   *Record  `json:"plan,omitempty"`
	DB     *Record  `json:"db,omitempty"`
}

// Report is the complete diff.  Every count is always present; a missing
// input is an error, never a zero report.
type Report struct {
	OK            bool  `json:"ok"`
	PlanRecords   int   `json:"plan_records"`
	DBRecords     int   `json:"db_records"`
	Match         int   `json:"match"`
	OnlyInPlan    int   `json:"only_in_plan"`
	OnlyInDB      int   `json:"only_in_db"`
	StateMismatch int   `json:"state_mismatch"`
	Unknown       int   `json:"unknown"`
	Rows          []Row `json:"rows"`
}

// LoadRecords reads a JSON export or a PLAN-style text list.
func LoadRecords(path string) ([]Record, error) {
	return nil, fmt.Errorf("taskshadow: LoadRecords not implemented")
}

// Diff reconciles the two sides.  It is pure: no I/O and no mutation.
func Diff(plan, db []Record) Report {
	return Report{}
}

// FormatText renders a compact human report.
func FormatText(r Report) string {
	return ""
}
