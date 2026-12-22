package credbroker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// EnvPromote is the operator gate for the trusted promote endpoint. Unlike
// delete-merged it defaults OFF: this lane delivers the prepare-only contract
// and fixtures; the real switch requires two manual shifts and a bad-image
// rollback drill first.
const EnvPromote = "BRIDGE_CRED_PROMOTE"

const (
	promotePath = "/v1/promote"
	OpPromote   = "promote"
)

// PromoteDenied and friends are the promote endpoint's refusal codes. They are
// distinct from delete-merged so audit rows can be reasoned about separately.
const (
	CodePromoteDenied       DenialCode = "promote-denied"
	CodeTrainNotGreen       DenialCode = "train-not-green"
	CodeTrainNotFastForward DenialCode = "train-not-fast-forward"
)

func defaultPromoteRepoWhitelist() map[string]string {
	return map[string]string{
		"stickland1101/bridge": "git/github",
	}
}

// Promote is the broker-internal trusted promote verifier mounted on the admin
// unix socket only. It accepts exactly one field, train_id, and independently
// re-reads the pipeline train row and live upstream refs to prove:
//
//   - repo is in the v1 whitelist (stickland1101/bridge only);
//   - train state is GREEN (red/observed/running are refused);
//   - the train head is contained in live beta and live main is an ancestor of
//     live beta (fast-forwardable promotion).
//
// It never pushes, never updates main/beta, and never issues or consumes a
// capability token. The current default is prepare-only: EnvPromote must be
// explicitly truthy, and even then the response action is
// "prepare-only-no-push".
type Promote struct {
	audit     *AuditLog
	entries   map[string]Entry
	git       *GitRelay
	whitelist map[string]string
	lookup    TrainLookup
	now       func() time.Time
	getenv    func(string) string
}

func newPromote(audit *AuditLog, entries map[string]Entry, git *GitRelay) *Promote {
	getenv := os.Getenv
	return &Promote{
		audit:     audit,
		entries:   entries,
		git:       git,
		whitelist: defaultPromoteRepoWhitelist(),
		lookup:    DefaultTrainLookup(getenv),
		now:       time.Now,
		getenv:    getenv,
	}
}

type promoteRequest struct {
	TrainID string `json:"train_id"`
}

type promoteResponse struct {
	OK        bool   `json:"ok"`
	Eligible  bool   `json:"eligible"`
	Mode      string `json:"mode"`
	TrainID   string `json:"train_id"`
	Repo      string `json:"repo,omitempty"`
	Branch    string `json:"branch,omitempty"`
	State     string `json:"state,omitempty"`
	HeadSHA   string `json:"head_sha,omitempty"`
	Main      string `json:"main,omitempty"`
	Beta      string `json:"beta,omitempty"`
	MergeBase string `json:"merge_base,omitempty"`
	Action    string `json:"action"`
}

type promoteAuditState struct {
	entry  string
	repo   string
	train  string
	head   string
	main   string
	beta   string
	state  string
	result string
	reason string
}

func (p *Promote) auditEvent(decision string, code DenialCode, st promoteAuditState) Event {
	detail := fmt.Sprintf("via=admin-socket mode=prepare-only train_id=%s repo=%s head=%s state=%s main=%s beta=%s result=%s reason=%s",
		nonEmpty(st.train, "none"), nonEmpty(st.repo, "none"), nonEmpty(st.head, "unknown"),
		nonEmpty(st.state, "unknown"), nonEmpty(st.main, "unknown"), nonEmpty(st.beta, "unknown"),
		nonEmpty(st.result, decision), nonEmpty(st.reason, "none"))
	return Event{
		TS:       p.now().UTC().Format(time.RFC3339Nano),
		Actor:    "admin",
		Event:    "use.promote",
		Entry:    st.entry,
		Op:       OpPromote,
		Scope:    st.train,
		Repo:     st.repo,
		Ref:      st.train,
		Decision: decision,
		Code:     string(code),
		Result:   nonEmpty(st.result, decision),
		Detail:   detail,
	}
}

func promoteSwitchOn(getenv func(string) string) bool {
	switch strings.ToLower(strings.TrimSpace(getenv(EnvPromote))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func (p *Promote) deny(w http.ResponseWriter, st promoteAuditState, dny *Denial, writeRow bool) {
	if dny.Op == "" {
		dny.Op = OpPromote
	}
	if dny.Entry == "" {
		dny.Entry = st.entry
	}
	if dny.Scope == "" {
		dny.Scope = st.train
	}
	if writeRow {
		if st.result == "" {
			st.result = "denied"
		}
		if st.reason == "" {
			st.reason = string(dny.Code)
		}
		_ = p.audit.Write(p.auditEvent("deny", dny.Code, st))
	}
	writeDenial(w, statusFor(dny.Code), dny)
}

func (p *Promote) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	st := promoteAuditState{}
	if !trustedDeleteMergedCaller(r.RemoteAddr) {
		p.deny(w, st, &Denial{Code: CodeScopeExceeded,
			Hint: "promote is only accepted on the broker admin socket or trusted localhost"}, true)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		p.deny(w, st, &Denial{Code: CodeMethodNotAllowed,
			Hint: "promote requires POST"}, true)
		return
	}
	var req promoteRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		p.deny(w, st, &Denial{Code: CodeBadRequest,
			Hint: "promote requires one small JSON object accepting train_id only"}, true)
		return
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		p.deny(w, st, &Denial{Code: CodeBadRequest,
			Hint: "promote accepts exactly one JSON object"}, true)
		return
	}
	trainID := strings.TrimSpace(req.TrainID)
	st.train = trainID
	if trainID == "" {
		p.deny(w, st, &Denial{Code: CodeBadRequest,
			Hint: "promote accepts train_id only and it must be non-empty"}, true)
		return
	}
	if !promoteSwitchOn(p.getenv) {
		p.deny(w, st, &Denial{Code: CodePromoteDenied,
			Hint: EnvPromote + " is off (default prepare-only); no live promote switch is active"}, true)
		return
	}
	if p.lookup == nil {
		p.deny(w, st, &Denial{Code: CodePromoteDenied,
			Hint: "trains table lookup is not wired; refusing to promote an unknown train"}, true)
		return
	}
	train, err := p.lookup(r.Context(), trainID)
	if err != nil {
		st.result = "denied"
		st.reason = "train-lookup-failed"
		p.deny(w, st, &Denial{Code: CodePromoteDenied,
			Hint: "train_id lookup failed in trains table; fail closed"}, true)
		return
	}
	st.head = train.HeadSHA
	st.state = train.State

	canonicalRepo, repoRef, err := normalizeDeleteMergedRepo(train.Repo)
	if err != nil {
		p.deny(w, st, &Denial{Code: CodeBadRequest,
			Hint: "train repo is not an exact owner/repo binding"}, true)
		return
	}
	st.repo = repoRef
	entryName, ok := p.whitelist[canonicalRepo]
	if !ok {
		p.deny(w, st, &Denial{Code: CodeRepoNotAllowed,
			Hint: "train repo is not in the promote whitelist"}, true)
		return
	}
	st.entry = entryName
	entry, ok := p.entries[entryName]
	if !ok || (entry.Kind != "" && entry.Kind != KindGit) {
		p.deny(w, st, &Denial{Code: CodeEntryNotAllowed, Entry: entryName,
			Hint: "configured git entry for the whitelisted repository is unavailable"}, true)
		return
	}
	if strings.ToUpper(strings.TrimSpace(train.State)) != "GREEN" {
		p.deny(w, st, &Denial{Code: CodeTrainNotGreen,
			Hint: "train state is not GREEN; promote requires a GREEN train"}, true)
		return
	}
	if isZeroOID(strings.TrimSpace(train.HeadSHA)) || !isHexOID(strings.TrimSpace(train.HeadSHA)) {
		p.deny(w, st, &Denial{Code: CodeBadRequest,
			Hint: "train head_sha is missing or not a valid non-zero object id"}, true)
		return
	}
	if p.git == nil || p.git.gitBin == "" {
		p.deny(w, st, &Denial{Code: CodeUpstreamError,
			Hint: "git binary unavailable"}, true)
		return
	}

	upstream, env, dny := deleteMergedGitEnv(entry, repoRef)
	if dny != nil {
		p.deny(w, st, &Denial{Code: CodeUpstreamError, Hint: "upstream credential unavailable"}, true)
		return
	}
	ctx := r.Context()
	mirror, err := os.MkdirTemp("", "cred-broker-promote-*")
	if err != nil {
		p.deny(w, st, &Denial{Code: CodeUpstreamError,
			Hint: "cannot create the verification mirror"}, true)
		return
	}
	defer os.RemoveAll(mirror)
	if _, err := p.git.runGitTimeout(ctx, ancestryLocalTimeout, mirror, nil, nil, "init", "--bare", "-q"); err != nil {
		p.deny(w, st, &Denial{Code: CodeUpstreamError,
			Hint: "cannot initialize the verification mirror"}, true)
		return
	}
	heads, err := p.git.remoteHeadsDetailed(ctx, mirror, env, upstream)
	if err != nil {
		p.deny(w, st, &Denial{Code: CodeUpstreamError,
			Hint: "cannot read the upstream refs", RetryAfter: deleteMergedBackoff}, true)
		return
	}
	live := map[string]string{}
	for _, h := range heads {
		live[h.ref] = h.oid
	}
	mainTip := live["refs/heads/main"]
	betaTip := live["refs/heads/beta"]
	st.main = nonEmpty(mainTip, "unknown")
	st.beta = nonEmpty(betaTip, "unknown")
	if mainTip == "" || betaTip == "" {
		p.deny(w, st, &Denial{Code: CodePromoteDenied,
			Hint: "live main/beta refs are required to verify fast-forward eligibility"}, true)
		return
	}

	trainHead := strings.TrimSpace(train.HeadSHA)
	trainInBeta, trainKnown := p.ancestor(ctx, mirror, upstream, env, trainHead, betaTip)
	if !trainKnown {
		p.deny(w, st, &Denial{Code: CodePromoteDenied,
			Hint: "cannot verify train head is contained in live beta; refusing (UNKNOWN)"}, true)
		return
	}
	if !trainInBeta {
		p.deny(w, st, &Denial{Code: CodeTrainNotFastForward,
			Hint: "train head is not contained in live beta; refusing promotion"}, true)
		return
	}
	mainFF, mainKnown := p.ancestor(ctx, mirror, upstream, env, mainTip, betaTip)
	if !mainKnown {
		p.deny(w, st, &Denial{Code: CodePromoteDenied,
			Hint: "cannot verify live main is an ancestor of live beta; refusing (UNKNOWN)"}, true)
		return
	}
	if !mainFF {
		p.deny(w, st, &Denial{Code: CodeTrainNotFastForward,
			Hint: "live main is not an ancestor of live beta; fast-forward prerequisite (backmerge) is not met"}, true)
		return
	}
	mergeBase := ""
	if out, err := p.git.runGitTimeout(ctx, ancestryLocalTimeout, mirror, nil, nil,
		"merge-base", mainTip, betaTip); err == nil {
		mergeBase = strings.TrimSpace(string(out))
	}

	st.result = "ok"
	ev := p.auditEvent("allow", "", st)
	if err := p.audit.Write(ev); err != nil {
		p.deny(w, st, &Denial{Code: CodeAuditDown,
			Hint: "audit unavailable; refusing to report promote eligibility"}, false)
		return
	}
	writeJSON(w, http.StatusOK, promoteResponse{
		OK: true, Eligible: true, Mode: "prepare-only", TrainID: train.TrainID,
		Repo: repoRef, Branch: train.Branch, State: strings.ToUpper(strings.TrimSpace(train.State)),
		HeadSHA: trainHead, Main: mainTip, Beta: betaTip, MergeBase: mergeBase,
		Action: "prepare-only-no-push",
	})
}

// ancestor reports whether a is an ancestor of b in the verification mirror,
// and whether that answer is known. Fetch/object/read failures return
// known=false so callers fail closed instead of treating UNKNOWN as non-FF or
// FF.
func (p *Promote) ancestor(ctx context.Context, mirror, upstream string, env []string, a, b string) (is, known bool) {
	if a == "" || b == "" || !isHexOID(a) || !isHexOID(b) {
		return false, false
	}
	if a == b {
		return true, true
	}
	fetchDir := mirror
	if cache := p.git.cacheRepo(ctx, upstream); cache != "" {
		if err := appendAlternate(mirror, filepath.Join(cache, "objects")); err == nil {
			fetchDir = cache
		}
	}
	_ = p.git.fetchOIDs(ctx, mirror, fetchDir, env, upstream, []string{a, b})
	if !p.git.objectPresent(ctx, mirror, a) || !p.git.objectPresent(ctx, mirror, b) {
		return false, false
	}
	_, err := p.git.runGitTimeout(ctx, ancestryLocalTimeout, mirror, nil, nil,
		"merge-base", "--is-ancestor", a, b)
	if err == nil {
		return true, true
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
		return false, true
	}
	// Any other error is UNKNOWN.
	return false, false
}
