package credbroker

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/trunk"
)

const (
	landPath = "/v1/land"
	OpLand   = "land"
)

// LandAdmin is the admin-plane trunk land decision endpoint (PLAN §1.4 trunk
// shadow exit). It is the automation caller DecideLand was missing: mounted
// on the 0600 admin unix socket only, never on the data plane, and it issues
// or accepts no capability token.
//
// The two operator switches (TRUNK_LAND_ENABLED / TRUNK_LAND_REAL) are read
// from the server process environment at request time and default off; any
// env or whitelist in the request body is discarded, so a caller cannot
// widen the repo whitelist or arm real mode. With both switches on the
// broker pushes refs/heads/main itself (land_push.go), re-proving live main
// (CAS), candidate tree == tested tree, and FF ancestry from upstream
// objects before one lease-guarded push with ls-remote readback.
type LandAdmin struct {
	audit     *AuditLog
	entries   map[string]Entry
	git       *GitRelay
	whitelist map[string]string
	now       func() time.Time
	getenv    func(string) string
}

func newLandAdmin(audit *AuditLog, entries map[string]Entry, git *GitRelay) *LandAdmin {
	return &LandAdmin{
		audit:     audit,
		entries:   entries,
		git:       git,
		whitelist: defaultPromoteRepoWhitelist(),
		now:       time.Now,
		getenv:    os.Getenv,
	}
}

// landEnv copies only the two closed-by-default land switches from the server
// environment into the decision request, mirroring the CLI gate
// (cmd/bridge trunkLandEnv): the rest of the process environment never enters
// the land record.
func (l *LandAdmin) landEnv() map[string]string {
	env := make(map[string]string, 2)
	for _, key := range []string{trunk.EnvTrunkLandEnabled, trunk.EnvTrunkLandReal} {
		if v := strings.TrimSpace(l.getenv(key)); v != "" {
			env[key] = v
		}
	}
	return env
}

func (l *LandAdmin) auditDecision(res trunk.LandResult) {
	if l.audit == nil {
		return
	}
	decision := "deny"
	if res.OK {
		decision = "allow"
	}
	detail := fmt.Sprintf("via=admin-socket mode=%s action=%s train_id=%s repo=%s head=%s main=%s verdict=%s pushed=%t reason=%s",
		nonEmpty(res.Mode, "shadow"), nonEmpty(res.Action, "denied"),
		nonEmpty(res.TrainID, "none"), nonEmpty(res.Repo, "none"),
		nonEmpty(res.CandidateHead, "unknown"), nonEmpty(res.Main, "unknown"),
		nonEmpty(string(res.Verdict), "unknown"), res.Pushed,
		nonEmpty(res.Code, "none"))
	_ = l.audit.Write(Event{
		TS:       l.now().UTC().Format(time.RFC3339Nano),
		Actor:    "admin",
		Event:    "use.land",
		Entry:    l.whitelist[res.Repo],
		Op:       OpLand,
		Scope:    res.TrainID,
		Repo:     res.Repo,
		Ref:      "refs/heads/main",
		Decision: decision,
		Code:     res.Code,
		Result:   nonEmpty(res.Action, decision),
		Detail:   detail,
	})
}

func (l *LandAdmin) deny(w http.ResponseWriter, dny *Denial) {
	if dny.Op == "" {
		dny.Op = OpLand
	}
	if l.audit != nil {
		_ = l.audit.Write(Event{
			TS:       l.now().UTC().Format(time.RFC3339Nano),
			Actor:    "admin",
			Event:    "use.land",
			Op:       OpLand,
			Ref:      "refs/heads/main",
			Decision: "deny",
			Code:     string(dny.Code),
			Result:   "denied",
			Detail:   "via=admin-socket reason=" + string(dny.Code),
		})
	}
	writeDenial(w, statusFor(dny.Code), dny)
}

func (l *LandAdmin) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !trustedDeleteMergedCaller(r.RemoteAddr) {
		l.deny(w, &Denial{Code: CodeScopeExceeded,
			Hint: "land is only accepted on the broker admin socket or trusted localhost"})
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		// statusFor has no 405 mapping; write the denial shape directly.
		if l.audit != nil {
			_ = l.audit.Write(Event{
				TS: l.now().UTC().Format(time.RFC3339Nano), Actor: "admin",
				Event: "use.land", Op: OpLand, Ref: "refs/heads/main",
				Decision: "deny", Code: string(CodeMethodNotAllowed), Result: "denied",
				Detail: "via=admin-socket reason=" + string(CodeMethodNotAllowed),
			})
		}
		writeDenial(w, http.StatusMethodNotAllowed, &Denial{Code: CodeMethodNotAllowed, Op: OpLand,
			Hint: "land requires POST"})
		return
	}
	var req trunk.LandRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		l.deny(w, &Denial{Code: CodeBadRequest,
			Hint: "land requires one small JSON land request object"})
		return
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		l.deny(w, &Denial{Code: CodeBadRequest,
			Hint: "land accepts exactly one JSON object"})
		return
	}
	// Server-side truth wins: switches from process env, whitelist from the
	// broker config. Caller-supplied values are discarded, never merged.
	req.Env = l.landEnv()
	req.Whitelist = l.whitelist
	// Shadow records would-land and never calls the push capability; real
	// mode (both switches) pushes via the broker-verified landPushFunc.
	// A failed/refused push is still a decision (code=push-failed, detail
	// names the refusal or readback-UNKNOWN state), not a gateway error:
	// callers judge ok/pushed, never the HTTP status alone.
	res, _ := trunk.DecideLand(r.Context(), req, l.landPushFunc(req))
	l.auditDecision(res)
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, res)
}
