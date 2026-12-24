// Package taskshadow computes a read-only reconciliation diff between the
// PLAN/authority running list and the executor observation side.  The core
// (Record, Diff, FormatText) is a pure function plus input parsing: no table,
// no trigger and no write path.  The optional Ledger (ledger.go) stores the
// observation side only, in an isolated shadow database, and never writes the
// authority.
package taskshadow

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Record is one side of the diff.  Attempts/Epoch are pointers so a missing
// field stays distinguishable from an explicit zero.  ObservedAt belongs to
// the observation side; UpdatedAt belongs to the authority side; both are
// optional and only used for staleness.
type Record struct {
	TaskID     string `json:"task_id"`
	State      string `json:"state"`
	Attempts   *int64 `json:"attempts,omitempty"`
	Epoch      *int64 `json:"epoch,omitempty"`
	ObservedAt *int64 `json:"observed_at,omitempty"`
	UpdatedAt  *int64 `json:"updated_at,omitempty"`
}

// Class is the machine-readable disposition of one task id.
type Class string

const (
	Match         Class = "MATCH"
	StateMismatch Class = "STATE_MISMATCH"
	OnlyInPlan    Class = "ONLY_IN_PLAN"
	OnlyInDB      Class = "ONLY_IN_DB"
	Stale         Class = "STALE"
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
// input is an error, never a zero report.  OK is true only when every count is
// zero (two explicit empty sides are a real zero).
type Report struct {
	OK            bool  `json:"ok"`
	PlanRecords   int   `json:"plan_records"`
	DBRecords     int   `json:"db_records"`
	Match         int   `json:"match"`
	OnlyInPlan    int   `json:"only_in_plan"`
	OnlyInDB      int   `json:"only_in_db"`
	StateMismatch int   `json:"state_mismatch"`
	Stale         int   `json:"stale"`
	Unknown       int   `json:"unknown"`
	Rows          []Row `json:"rows"`
}

// planLine matches the real CLI PLAN export:
//
//   - [ ] title — state=queued task_id=t1 epoch=1 owner=o1
//
// attempts is optional because older exports do not carry it; a missing
// attempts stays missing (UNKNOWN), it is never inferred as zero.
var planLine = regexp.MustCompile(`^-\s+\[([ xX])\]\s+.*?state=(\S+)\s+task_id=(\S+)\s+epoch=(-?\d+)(?:\s+attempts=(-?\d+))?`)

// LoadRecords reads a JSON export (`[{...}]`) or a PLAN-style text list.
// A missing/empty/unparsable input is an error: missing must not read as zero.
func LoadRecords(path string) ([]Record, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("taskshadow: read %s: %w", path, err)
	}
	text := strings.TrimSpace(string(raw))
	if text == "" {
		return nil, fmt.Errorf("taskshadow: %s is empty (use [] for an explicit zero)", path)
	}
	if strings.HasPrefix(text, "[") {
		var recs []Record
		if err := json.Unmarshal([]byte(text), &recs); err != nil {
			return nil, fmt.Errorf("taskshadow: parse %s: %w", path, err)
		}
		if recs == nil {
			recs = []Record{}
		}
		return recs, nil
	}
	var recs []Record
	for i, line := range strings.Split(text, "\n") {
		m := planLine.FindStringSubmatch(strings.TrimSpace(line))
		if m == nil {
			continue
		}
		epoch, err := strconv.ParseInt(m[4], 10, 64)
		if err != nil {
			return nil, fmt.Errorf("taskshadow: %s line %d: epoch: %w", path, i+1, err)
		}
		rec := Record{TaskID: m[3], State: m[2], Epoch: &epoch}
		if m[5] != "" {
			attempts, err := strconv.ParseInt(m[5], 10, 64)
			if err != nil {
				return nil, fmt.Errorf("taskshadow: %s line %d: attempts: %w", path, i+1, err)
			}
			rec.Attempts = &attempts
		}
		recs = append(recs, rec)
	}
	if len(recs) == 0 {
		return nil, fmt.Errorf("taskshadow: %s has no JSON records and no PLAN lines", path)
	}
	return recs, nil
}

// DigestRecords is the canonical digest of one diff side (sorted
// task_id|state|attempts|epoch|updated_at lines, sha256 hex). It lets a
// receipt pin exactly which PLAN export was diffed, so a later reader can
// tell a true PLAN-vs-DB reconciliation from an authority self-diff.
func DigestRecords(recs []Record) string {
	lines := make([]string, 0, len(recs))
	for _, r := range recs {
		lines = append(lines, fmt.Sprintf("%s|%s|%s|%s|%s",
			r.TaskID, r.State, intPtrString(r.Attempts), intPtrString(r.Epoch), intPtrString(r.UpdatedAt)))
	}
	sort.Strings(lines)
	sum := sha256.Sum256([]byte(strings.Join(lines, "\n")))
	return hex.EncodeToString(sum[:])
}

// Diff reconciles the two sides.  It is pure: no I/O and no mutation.  Every
// task id appears exactly once in Rows.  A duplicate id or a missing
// attempts/epoch is UNKNOWN, never a silent MATCH.
func Diff(plan, db []Record) Report {
	rep := Report{
		PlanRecords: len(plan), DBRecords: len(db),
		Rows: []Row{},
	}
	planByID := map[string][]Record{}
	dbByID := map[string][]Record{}
	var bad []Row
	for _, r := range plan {
		if strings.TrimSpace(r.TaskID) == "" {
			bad = append(bad, Row{Class: Unknown, Reason: "missing_task_id", Plan: recordPtr(r)})
			continue
		}
		planByID[r.TaskID] = append(planByID[r.TaskID], r)
	}
	for _, r := range db {
		if strings.TrimSpace(r.TaskID) == "" {
			bad = append(bad, Row{Class: Unknown, Reason: "missing_task_id", DB: recordPtr(r)})
			continue
		}
		dbByID[r.TaskID] = append(dbByID[r.TaskID], r)
	}
	ids := make([]string, 0, len(planByID)+len(dbByID))
	seen := map[string]bool{}
	for id := range planByID {
		ids = append(ids, id)
		seen[id] = true
	}
	for id := range dbByID {
		if !seen[id] {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	for _, id := range ids {
		ps, ds := planByID[id], dbByID[id]
		row := Row{TaskID: id}
		if len(ps) > 0 {
			row.Plan = recordPtr(ps[0])
		}
		if len(ds) > 0 {
			row.DB = recordPtr(ds[0])
		}
		switch {
		case len(ps) > 1 || len(ds) > 1:
			row.Class, row.Reason = Unknown, "duplicate_task_id"
		case len(ps) == 0:
			if miss := missingFields(ds[0]); len(miss) > 0 {
				row.Class, row.Reason = Unknown, "missing_"+strings.Join(miss, ",missing_")
			} else {
				row.Class, row.Reason = OnlyInDB, "absent_in_plan"
			}
		case len(ds) == 0:
			if miss := missingFields(ps[0]); len(miss) > 0 {
				row.Class, row.Reason = Unknown, "missing_"+strings.Join(miss, ",missing_")
			} else {
				row.Class, row.Reason = OnlyInPlan, "absent_in_db"
			}
		default:
			p, d := ps[0], ds[0]
			if miss := missingFields(p); len(miss) > 0 {
				row.Class, row.Reason = Unknown, "missing_"+strings.Join(miss, ",missing_")
				break
			}
			if miss := missingFields(d); len(miss) > 0 {
				row.Class, row.Reason = Unknown, "missing_"+strings.Join(miss, ",missing_")
				break
			}
			var fields []string
			if p.State != d.State {
				fields = append(fields, "state")
			}
			if *p.Attempts != *d.Attempts {
				fields = append(fields, "attempts")
			}
			if *p.Epoch != *d.Epoch {
				fields = append(fields, "epoch")
			}
			if len(fields) > 0 {
				row.Class, row.Fields, row.Reason = StateMismatch, fields, strings.Join(fields, ",")
				break
			}
			if p.UpdatedAt != nil && d.ObservedAt != nil && *d.ObservedAt < *p.UpdatedAt {
				row.Class, row.Reason = Stale, "stale_observation"
				break
			}
			row.Class = Match
		}
		switch row.Class {
		case Match:
			rep.Match++
		case OnlyInPlan:
			rep.OnlyInPlan++
		case OnlyInDB:
			rep.OnlyInDB++
		case StateMismatch:
			rep.StateMismatch++
		case Stale:
			rep.Stale++
		case Unknown:
			rep.Unknown++
		}
		rep.Rows = append(rep.Rows, row)
	}
	for _, row := range bad {
		rep.Unknown++
		rep.Rows = append(rep.Rows, row)
	}
	rep.OK = rep.OnlyInPlan+rep.OnlyInDB+rep.StateMismatch+rep.Stale+rep.Unknown == 0
	return rep
}

func recordPtr(r Record) *Record { return &r }

func missingFields(r Record) []string {
	var miss []string
	if r.Attempts == nil {
		miss = append(miss, "attempts")
	}
	if r.Epoch == nil {
		miss = append(miss, "epoch")
	}
	if strings.TrimSpace(r.State) == "" {
		miss = append(miss, "state")
	}
	return miss
}

// FormatText renders a compact deterministic human report.
func FormatText(r Report) string {
	var b strings.Builder
	fmt.Fprintf(&b, "shadow diff: plan=%d db=%d match=%d only_in_plan=%d only_in_db=%d state_mismatch=%d stale=%d unknown=%d ok=%t\n",
		r.PlanRecords, r.DBRecords, r.Match, r.OnlyInPlan, r.OnlyInDB, r.StateMismatch, r.Stale, r.Unknown, r.OK)
	for _, row := range r.Rows {
		fmt.Fprintf(&b, "  %-14s %s", row.Class, row.TaskID)
		if row.Reason != "" {
			fmt.Fprintf(&b, " reason=%s", row.Reason)
		}
		if len(row.Fields) > 0 {
			fmt.Fprintf(&b, " fields=%s", strings.Join(row.Fields, ","))
		}
		b.WriteByte('\n')
	}
	return b.String()
}
