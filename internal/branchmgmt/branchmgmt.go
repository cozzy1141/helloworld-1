// Package branchmgmt integrates branch management into bridge (plan-b9fab6eb):
// broker propose manifest (shadow-first), A-H classification, naming/SLA,
// metrics, append-only deletion audit. Execute is gated by
// BRANCH_DELETE_ENABLED (default off); lane callers are forbidden.
// Source spec: branch-management-20261222.md. Scenarios frozen in SCENARIOS.md.
package branchmgmt

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
)

var (
	ErrForbidden = errors.New("lane token 403: branch delete")
	ErrBlocked   = errors.New("branch delete blocked")
)

var protectedPrefixes = []string{"main", "beta", "crawl", "backup"}

var nameTypes = map[string]bool{
	"fix": true, "feat": true, "report": true, "audit": true,
	"investigate": true, "merge": true, "integrate": true,
	"cleanup": true, "probe": true,
}

var narrativeTypes = map[string]bool{"report": true, "audit": true, "investigate": true}

type Candidate struct {
	Branch       string `json:"branch"`
	Head         string `json:"head"`
	ExpectedHead string `json:"expected_head"`
	AheadBy      *int   `json:"ahead_by"` // nil = API fault / head unknown, fail-closed
	InFlight     bool   `json:"in_flight,omitempty"`
	Equivalent   bool   `json:"equivalent,omitempty"`
	Archived     bool   `json:"archived,omitempty"`
	Abandoned    bool   `json:"abandoned,omitempty"`
	Bundled      bool   `json:"bundled,omitempty"`
	Orphan       bool   `json:"orphan,omitempty"`
}

type Verdict struct {
	Tier   string `json:"tier"`
	Action string `json:"action"` // delete | keep | manual
	Reason string `json:"reason"`
}

func isProtected(b string) bool {
	for _, p := range protectedPrefixes {
		if b == p || strings.HasPrefix(b, p+"/") {
			return true
		}
	}
	return false
}

func branchType(b string) string {
	if i := strings.Index(b, "/"); i >= 0 {
		return b[:i]
	}
	return ""
}

// Classify assigns A-H tier. Order is the safety order: protected first,
// unknown head fail-closed, ancestor before equivalence/narrative.
func Classify(c Candidate) Verdict {
	switch {
	case isProtected(c.Branch) || c.InFlight:
		return Verdict{"A", "keep", "protected_or_in_flight"}
	case c.AheadBy == nil || c.Head == "":
		return Verdict{"H", "keep", "head_unknown_fail_closed"}
	case *c.AheadBy == 0:
		return Verdict{"B", "delete", "ancestor_merged"}
	case c.Equivalent:
		return Verdict{"C", "manual", "squash_equivalent"}
	case narrativeTypes[branchType(c.Branch)]:
		if c.Archived {
			return Verdict{"D", "delete", "narrative_archived"}
		}
		return Verdict{"D", "keep", "narrative_not_archived"}
	case c.Abandoned:
		if c.Bundled {
			return Verdict{"F", "delete", "abandoned_bundled"}
		}
		return Verdict{"F", "keep", "abandoned_no_bundle"}
	case c.Orphan:
		return Verdict{"G", "manual", "orphan"}
	default:
		return Verdict{"E", "keep", "unmerged_queue"}
	}
}

type Entry struct {
	Branch       string `json:"branch"`
	ExpectedHead string `json:"expected_head"`
	Head         string `json:"head"`
	Verdict
}

type Manifest struct {
	Repo        string  `json:"repo"`
	Target      string  `json:"target"`
	Entries     []Entry `json:"entries"`
	Created     int64   `json:"created"`
	TTLS        int64   `json:"ttl_s"`
	ManifestID  string  `json:"manifest_id"`
	ConfirmHash string  `json:"confirm_hash"`
}

// Propose builds a dry-run manifest (TTL 24h, head locked). Shadow-safe:
// propose never deletes. Lane role is forbidden.
func Propose(repo, target string, cands []Candidate, callerRole string, now int64) (Manifest, error) {
	if callerRole == "lane" {
		return Manifest{}, ErrForbidden
	}
	m := Manifest{Repo: repo, Target: target, Created: now, TTLS: 86400}
	for _, c := range cands {
		exp := c.ExpectedHead
		if exp == "" {
			exp = c.Head
		}
		m.Entries = append(m.Entries, Entry{c.Branch, exp, c.Head, Classify(c)})
	}
	body, _ := json.Marshal(struct {
		Repo    string  `json:"repo"`
		Target  string  `json:"target"`
		Entries []Entry `json:"entries"`
		Created int64   `json:"created"`
		TTLS    int64   `json:"ttl_s"`
	}{m.Repo, m.Target, m.Entries, m.Created, m.TTLS})
	sum := sha256.Sum256(body)
	m.ConfirmHash = hex.EncodeToString(sum[:])
	m.ManifestID = m.ConfirmHash[:16]
	return m, nil
}

type ExecResult struct {
	Deleted    []string `json:"deleted"`
	Skipped    []string `json:"skipped"`
	ManifestID string   `json:"manifest_id"`
}

// Execute deletes only delete-action entries whose head still matches the
// manifest lock. Default-off kill switch, confirm hash, TTL, and the
// all-heads-moved circuit breaker all fail closed with zero deletions.
func Execute(m Manifest, confirmHash string, currentHeads map[string]string, enabled bool, now int64, audit *AuditLog) (ExecResult, error) {
	if !enabled {
		return ExecResult{}, ErrBlocked
	}
	if confirmHash != m.ConfirmHash {
		return ExecResult{}, ErrBlocked
	}
	if now-m.Created > m.TTLS {
		return ExecResult{}, ErrBlocked
	}
	var deletable, moved []Entry
	for _, e := range m.Entries {
		if e.Action != "delete" {
			continue
		}
		deletable = append(deletable, e)
		if currentHeads[e.Branch] != e.ExpectedHead {
			moved = append(moved, e)
		}
	}
	if len(deletable) > 0 && len(moved) == len(deletable) {
		return ExecResult{}, ErrBlocked // reject circuit breaker
	}
	movedSet := map[string]bool{}
	res := ExecResult{ManifestID: m.ManifestID}
	for _, e := range moved {
		movedSet[e.Branch] = true
		res.Skipped = append(res.Skipped, e.Branch)
	}
	for _, e := range deletable {
		if movedSet[e.Branch] {
			continue
		}
		res.Deleted = append(res.Deleted, e.Branch)
		if audit != nil {
			audit.Append(e.Branch, e.ExpectedHead, m.Target, e.Tier, e.Reason, "broker")
		}
	}
	return res, nil
}

var nameRe = regexp.MustCompile(`^([a-z]+)/[a-z0-9][a-z0-9-]*-(\d{8})(-r\d+)?$`)

// ValidName enforces <type>/<slug>-<YYYYMMDD>[-rN] with the closed type set.
func ValidName(b string) bool {
	m := nameRe.FindStringSubmatch(b)
	return m != nil && nameTypes[m[1]]
}

// SLA judges branch age by DB event time (age supplied by caller).
func SLA(state string, ageH float64) string {
	switch state {
	case "pending":
		if ageH > 6 {
			return "P0"
		}
		if ageH > 2 {
			return "warn"
		}
		return "ok"
	case "merged_undeleted", "report_archived":
		if ageH > 2 {
			return "overdue"
		}
		return "ok"
	case "in_flight":
		if ageH > 24 {
			return "zombie"
		}
		return "ok"
	}
	return "UNKNOWN"
}

// Metrics: nil source is UNKNOWN, never zero-filled.
func Metrics(branches []Candidate) map[string]any {
	if branches == nil {
		return map[string]any{"state": "UNKNOWN"}
	}
	tiers := map[string]int{}
	for _, c := range branches {
		tiers[Classify(c).Tier]++
	}
	return map[string]any{"state": "ok", "total": len(branches), "tiers": tiers}
}

// AuditLog is the branch_deletions append-only hash chain. Restore is only
// possible for audited branches at their original head.
type AuditLog struct{ Rows []AuditRow }

type AuditRow struct {
	Branch    string `json:"branch"`
	Head      string `json:"head"`
	Target    string `json:"target"`
	Tier      string `json:"tier"`
	Reason    string `json:"reason"`
	Requester string `json:"requester"`
	Prev      string `json:"prev"`
	Hash      string `json:"hash"`
}

func (a *AuditLog) Append(branch, head, target, tier, reason, requester string) AuditRow {
	prev := strings.Repeat("0", 64)
	if n := len(a.Rows); n > 0 {
		prev = a.Rows[n-1].Hash
	}
	row := AuditRow{Branch: branch, Head: head, Target: target, Tier: tier,
		Reason: reason, Requester: requester, Prev: prev}
	body, _ := json.Marshal(struct {
		Branch    string `json:"branch"`
		Head      string `json:"head"`
		Target    string `json:"target"`
		Tier      string `json:"tier"`
		Reason    string `json:"reason"`
		Requester string `json:"requester"`
		Prev      string `json:"prev"`
	}{row.Branch, row.Head, row.Target, row.Tier, row.Reason, row.Requester, row.Prev})
	sum := sha256.Sum256(body)
	row.Hash = hex.EncodeToString(sum[:])
	a.Rows = append(a.Rows, row)
	return row
}

func (a *AuditLog) Verify() bool {
	prev := strings.Repeat("0", 64)
	for _, r := range a.Rows {
		if r.Prev != prev {
			return false
		}
		body, _ := json.Marshal(struct {
			Branch    string `json:"branch"`
			Head      string `json:"head"`
			Target    string `json:"target"`
			Tier      string `json:"tier"`
			Reason    string `json:"reason"`
			Requester string `json:"requester"`
			Prev      string `json:"prev"`
		}{r.Branch, r.Head, r.Target, r.Tier, r.Reason, r.Requester, r.Prev})
		sum := sha256.Sum256(body)
		if hex.EncodeToString(sum[:]) != r.Hash {
			return false
		}
		prev = r.Hash
	}
	return true
}

func (a *AuditLog) RestoreTarget(branch string) (string, bool) {
	for i := len(a.Rows) - 1; i >= 0; i-- {
		if a.Rows[i].Branch == branch {
			return a.Rows[i].Head, true
		}
	}
	return "", false
}
