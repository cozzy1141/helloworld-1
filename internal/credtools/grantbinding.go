package credtools

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/credbroker"
	"github.com/stickland1101/bridge/internal/laneqsink"
)

// Capability grant self-check consistency (spawn P0 slice).
//
// GET /v1/capability/self already answers "what may this token do?", but a
// session still had to eyeball scope/repo against its folder/workdir: a
// grant bound to the okx repo dispatched into /work/bridge (folder 74)
// only surfaced as a push refusal. CheckGrantBinding is the pure verdict
// over the self DTO plus the caller's expectation, so doctor (and any
// dispatch-side preflight) can fail before work starts.
//
// Import note: credtools -> laneqsink is acyclic today (laneqsink depends
// only on fslock+lanequeue, neither of which reaches credtools/credbroker),
// so the workdir->project/folder mapping stays single-sourced in
// laneqsink.MapWorkdir instead of a copied table that would drift. The
// cost is dependency weight for credtools consumers; if that ever bites,
// extract the mapping table into a leaf package rather than copying it.

// CapabilitySelf mirrors the GET /v1/capability/self wire DTO
// (credbroker.capabilitySelfResponse, unexported there). It carries grant
// coordinates only: no token, no token hash, no upstream secret.
type CapabilitySelf struct {
	ID           string                `json:"id"`
	Kind         string                `json:"kind"`
	Repo         string                `json:"repo"`
	Lane         string                `json:"lane,omitempty"`
	Lease        string                `json:"lease,omitempty"`
	Trace        string                `json:"trace,omitempty"`
	Session      string                `json:"session,omitempty"`
	Backend      string                `json:"backend,omitempty"`
	Status       string                `json:"status"`
	IssuedAt     time.Time             `json:"issued_at"`
	ExpiresAt    time.Time             `json:"expires_at"`
	MaxExpiresAt time.Time             `json:"max_expires_at,omitempty"`
	RenewCount   int                   `json:"renew_count"`
	Grants       []CapabilitySelfGrant `json:"grants"`
	MergeRefs    []string              `json:"merge_refs"`
}

// CapabilitySelfGrant mirrors one grant in the self DTO.
type CapabilitySelfGrant struct {
	Entry            string   `json:"entry"`
	Ops              []string `json:"ops"`
	RefAllow         []string `json:"ref_allow,omitempty"`
	RefDeny          []string `json:"ref_deny,omitempty"`
	Force            bool     `json:"force"`
	Delete           bool     `json:"delete"`
	MergeRef         string   `json:"merge_ref,omitempty"`
	AllowIntegration bool     `json:"allow_integration,omitempty"`
	GrantType        string   `json:"grant_type"`
	Models           []string `json:"models,omitempty"`
	QuotaRequests    int      `json:"quota_requests,omitempty"`
	QuotaTokens      int64    `json:"quota_tokens,omitempty"`
	Hosts            []string `json:"hosts,omitempty"`
}

// GrantBindingWant is the caller's expectation. Repo/Workdir name where
// the session believes it is; FolderID 0 means "not asserted" (the mapped
// folder is still reported). Entry/Op/Ref are optional coverage probes:
// each set field must be covered by some grant, staged entry -> op -> ref.
type GrantBindingWant struct {
	Repo     string
	Workdir  string
	FolderID int
	Entry    string
	Op       string
	Ref      string
}

// GrantBindingScope summarizes the grant that covered the entry/op/ref
// probe. Nil when no probe was asked or none covered it.
type GrantBindingScope struct {
	Entry    string   `json:"entry"`
	Ops      []string `json:"ops"`
	RefAllow []string `json:"ref_allow,omitempty"`
	MergeRef string   `json:"merge_ref,omitempty"`
}

// GrantBindingVerdict is the consistency result. Unknown/missing inputs
// are never zero-filled into a pass: Consistent=false with a named reason,
// FolderID nil and Project empty when the workdir does not map.
type GrantBindingVerdict struct {
	Consistent bool               `json:"consistent"`
	Reasons    []string           `json:"reasons"`
	Repo       string             `json:"repo"`
	Project    string             `json:"project,omitempty"`
	Workdir    string             `json:"workdir"`
	FolderID   *int               `json:"folder_id,omitempty"`
	Scope      *GrantBindingScope `json:"scope,omitempty"`
}

// Reason codes for GrantBindingVerdict.Reasons (stable wire strings).
const (
	ReasonUnknownWorkdir        = "unknown_workdir"
	ReasonFolderMismatch        = "folder_mismatch"
	ReasonRepoMismatch          = "repo_mismatch"
	ReasonRepoUnboundOrWildcard = "repo_unbound_or_wildcard"
	ReasonKindNotGit            = "kind_not_git"
	ReasonStatusNotActive       = "status_not_active"
	ReasonNoGrantForEntry       = "no_grant_for_entry"
	ReasonNoGrantForOp          = "no_grant_for_op"
	ReasonNoGrantForRef         = "no_grant_for_ref"
)

// CheckGrantBinding judges self against want. Pure: no I/O, no token.
// Reasons accumulate (a verdict can name several independent problems),
// except the entry/op/ref coverage stages, which report only the first
// uncovered stage so the caller fixes one layer at a time.
func CheckGrantBinding(self CapabilitySelf, want GrantBindingWant) GrantBindingVerdict {
	v := GrantBindingVerdict{
		Reasons: []string{},
		Repo:    strings.TrimSpace(self.Repo),
		Workdir: strings.TrimSpace(want.Workdir),
	}
	add := func(r string) { v.Reasons = append(v.Reasons, r) }

	if strings.TrimSpace(self.Kind) != credbroker.KindGit {
		add(ReasonKindNotGit)
	}
	if strings.TrimSpace(self.Status) != credbroker.StatusActive {
		add(ReasonStatusNotActive)
	}

	// Workdir -> project/folder is allowlist-only (laneqsink.MapWorkdir
	// rejects unknown paths rather than guessing a prefix).
	if project, folderID, err := laneqsink.MapWorkdir(want.Workdir); err != nil {
		add(ReasonUnknownWorkdir)
	} else {
		v.Project = project
		fid := folderID
		v.FolderID = &fid
		if want.FolderID != 0 && want.FolderID != folderID {
			add(ReasonFolderMismatch)
		}
	}

	// Repo binding compares normalized forms on both sides
	// (normalizeCapabilityRepo: lower-case, optional .git suffix), so
	// "owner/name.git" or a case variant is the same repo, not a
	// mismatch. An unbound, wildcard or malformed repo can never prove
	// it belongs in this workdir, even when the caller asserts no repo;
	// a malformed asserted repo can never match a bound one.
	selfRepo, selfBound := normalizeCapabilityRepo(v.Repo)
	wantRepo := strings.TrimSpace(want.Repo)
	switch {
	case !selfBound:
		add(ReasonRepoUnboundOrWildcard)
	case wantRepo != "":
		if wantNorm, ok := normalizeCapabilityRepo(wantRepo); !ok || wantNorm != selfRepo {
			add(ReasonRepoMismatch)
		}
	}

	if scope, reason := grantCoverage(self.Grants, want); reason != "" {
		add(reason)
	} else {
		v.Scope = scope
	}

	v.Consistent = len(v.Reasons) == 0
	return v
}

// grantCoverage stages entry -> op -> ref over the grants. It returns the
// covering grant's scope, or the first uncovered stage's reason. With no
// probe fields set it returns (nil, ""): nothing was asked.
func grantCoverage(grants []CapabilitySelfGrant, want GrantBindingWant) (*GrantBindingScope, string) {
	entry := strings.TrimSpace(want.Entry)
	op := strings.TrimSpace(want.Op)
	ref := strings.TrimSpace(want.Ref)
	if entry == "" && op == "" && ref == "" {
		return nil, ""
	}
	var byEntry []CapabilitySelfGrant
	for _, g := range grants {
		if entry == "" || strings.TrimSpace(g.Entry) == entry {
			byEntry = append(byEntry, g)
		}
	}
	if entry != "" && len(byEntry) == 0 {
		return nil, ReasonNoGrantForEntry
	}
	var byOp []CapabilitySelfGrant
	for _, g := range byEntry {
		if op == "" || grantHasOp(g, op) {
			byOp = append(byOp, g)
		}
	}
	if op != "" && len(byOp) == 0 {
		return nil, ReasonNoGrantForOp
	}
	for _, g := range byOp {
		if ref == "" || grantCoversRef(g, ref) {
			return &GrantBindingScope{
				Entry:    g.Entry,
				Ops:      append([]string(nil), g.Ops...),
				RefAllow: append([]string(nil), g.RefAllow...),
				MergeRef: g.MergeRef,
			}, ""
		}
	}
	return nil, ReasonNoGrantForRef
}

func grantHasOp(g CapabilitySelfGrant, op string) bool {
	for _, o := range g.Ops {
		if strings.TrimSpace(o) == op {
			return true
		}
	}
	return false
}

// grantCoversRef mirrors credbroker.matchRef semantics ('*' spans '/',
// '?' is one byte) plus the merge_ref exact binding; ref_deny vetoes.
func grantCoversRef(g CapabilitySelfGrant, ref string) bool {
	for _, p := range g.RefDeny {
		if matchRefGlob(p, ref) {
			return false
		}
	}
	if strings.TrimSpace(g.MergeRef) == ref {
		return true
	}
	for _, p := range g.RefAllow {
		if matchRefGlob(p, ref) {
			return true
		}
	}
	return false
}

func matchRefGlob(pattern, ref string) bool {
	p := strings.TrimSpace(pattern)
	if p == "" || ref == "" {
		return false
	}
	if p == ref {
		return true
	}
	// Iterative glob with single-star backtracking (same shape as
	// credbroker.globMatch, kept local: that helper is unexported).
	pi, si := 0, 0
	star, mark := -1, 0
	for si < len(ref) {
		switch {
		case pi < len(p) && (p[pi] == '?' || p[pi] == ref[si]):
			pi++
			si++
		case pi < len(p) && p[pi] == '*':
			star = pi
			mark = si
			pi++
		case star >= 0:
			pi = star + 1
			mark++
			si = mark
		default:
			return false
		}
	}
	for pi < len(p) && p[pi] == '*' {
		pi++
	}
	return pi == len(p)
}

// FetchCapabilitySelf reads GET /v1/capability/self from the broker base
// URL with the session's own capability token. The token is sent as a
// bearer header only; it never appears in errors or the returned DTO.
// Both base spellings (bare root and credbroker.DataPathPrefix) are
// tried, matching brokerHealthURLs.
func FetchCapabilitySelf(brokerURL, token string, client *http.Client) (CapabilitySelf, error) {
	var self CapabilitySelf
	base := strings.TrimRight(strings.TrimSpace(brokerURL), "/")
	if base == "" {
		return self, fmt.Errorf("capability self: empty broker URL")
	}
	if strings.TrimSpace(token) == "" {
		return self, fmt.Errorf("capability self: no capability token")
	}
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Second}
	}
	targets := []string{base + "/v1/capability/self"}
	if !strings.HasSuffix(base, credbroker.DataPathPrefix) {
		targets = append(targets, base+credbroker.DataPathPrefix+"/v1/capability/self")
	}
	var last string
	for _, target := range targets {
		req, err := http.NewRequest(http.MethodGet, target, nil)
		if err != nil {
			return self, fmt.Errorf("capability self: %w", err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := client.Do(req)
		if err != nil {
			last = RedactKeyish(err.Error())
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		if resp.StatusCode == http.StatusNotFound && len(targets) > 1 {
			last = "HTTP 404"
			continue
		}
		if resp.StatusCode != http.StatusOK {
			return self, fmt.Errorf("capability self: HTTP %d", resp.StatusCode)
		}
		if err := json.Unmarshal(body, &self); err != nil {
			return self, fmt.Errorf("capability self: decode: %w", err)
		}
		return self, nil
	}
	return self, fmt.Errorf("capability self: unreachable: %s", last)
}

// grantBindingCheck is doctor's fatal grant-binding line. Detail names
// reason codes and coordinates only, never a credential value.
func grantBindingCheck(opts DoctorOptions) DoctorCheck {
	fetch := opts.SelfFetch
	if fetch == nil {
		fetch = func() (CapabilitySelf, error) {
			return FetchCapabilitySelf(
				opts.getenv(credbroker.EnvCredURL),
				opts.getenv(credbroker.EnvCredToken), nil)
		}
	}
	self, err := fetch()
	if err != nil {
		return DoctorCheck{Name: "grant-binding", OK: false, Fatal: true,
			Detail: "self fetch failed: " + RedactKeyish(err.Error())}
	}
	v := CheckGrantBinding(self, GrantBindingWant{
		Repo: opts.ExpectRepo, Workdir: opts.ExpectWorkdir,
		FolderID: opts.ExpectFolderID, Entry: opts.ExpectEntry,
		Op: opts.ExpectOp, Ref: opts.ExpectRef,
	})
	folder := "unknown"
	if v.FolderID != nil {
		folder = fmt.Sprintf("%d", *v.FolderID)
	}
	if v.Consistent {
		return DoctorCheck{Name: "grant-binding", OK: true, Fatal: true,
			Detail: fmt.Sprintf("consistent repo=%s project=%s folder=%s workdir=%s",
				v.Repo, v.Project, folder, v.Workdir)}
	}
	return DoctorCheck{Name: "grant-binding", OK: false, Fatal: true,
		Detail: fmt.Sprintf("inconsistent reasons=%s repo=%s project=%s folder=%s workdir=%s",
			strings.Join(v.Reasons, ","), v.Repo, orDash(v.Project), folder, v.Workdir)}
}
