package credbroker

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type promoteTestEnv struct {
	*e2e
	admin    *httptest.Server
	adminURL string
	trains   map[string]TrainRecord
}

func newPromoteTest(t *testing.T) *promoteTestEnv {
	t.Helper()
	e := newE2E(t, defaultE2EGrants())
	x := &promoteTestEnv{e2e: e, trains: map[string]TrainRecord{}}
	e.server.Promote.whitelist = map[string]string{"owner/demo": "git/test"}
	e.server.Promote.lookup = func(_ context.Context, trainID string) (TrainRecord, error) {
		rec, ok := x.trains[trainID]
		if !ok {
			return TrainRecord{}, ErrTrainNotFound
		}
		return rec, nil
	}
	admin := httptest.NewServer(e.server.AdminHandler())
	t.Cleanup(admin.Close)
	x.admin, x.adminURL = admin, admin.URL
	return x
}

func (x *promoteTestEnv) postRaw(path string, body string) (int, map[string]any) {
	x.t.Helper()
	resp, err := http.Post(x.adminURL+path, "application/json", bytes.NewBufferString(body))
	if err != nil {
		x.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		x.t.Fatalf("response not JSON: %v: %s", err, raw)
	}
	return resp.StatusCode, out
}

func (x *promoteTestEnv) postPromote(trainID string) (int, map[string]any) {
	x.t.Helper()
	body, _ := json.Marshal(map[string]string{"train_id": trainID})
	return x.postRaw(promotePath, string(body))
}

func (x *promoteTestEnv) lastPromoteEvent(decision string) *Event {
	x.t.Helper()
	evs := x.events()
	for i := len(evs) - 1; i >= 0; i-- {
		if evs[i].Event == "use.promote" && evs[i].Decision == decision {
			return &evs[i]
		}
	}
	return nil
}

func (x *promoteTestEnv) createMergedBranch(branch, target string) string {
	x.t.Helper()
	work := filepath.Join(x.t.TempDir(), "work-merged")
	x.mustRun("", "clone", "-q", x.bare, work)
	if target != "main" && x.bareRev("refs/heads/"+target) == "" {
		x.mustRun(work, "push", "-q", "origin", "HEAD:refs/heads/"+target)
	}
	x.mustRun(work, "checkout", "-q", "-b", branch)
	x.commit(work, "file-"+strings.ReplaceAll(branch, "/", "-")+".txt", "content\n", "commit "+branch)
	head := strings.TrimSpace(x.mustRun(work, "rev-parse", "HEAD"))
	x.mustRun(work, "push", "-q", "origin", "HEAD:refs/heads/"+branch)
	x.mustRun(work, "fetch", "-q", "origin")
	x.mustRun(work, "checkout", "-q", "-B", target, "origin/"+target)
	x.mustRun(work, "merge", "-q", "--no-ff", branch, "-m", "merge "+branch)
	x.mustRun(work, "push", "-q", "origin", target)
	return head
}

func (x *promoteTestEnv) createBetaWithFeature(branch string) (featureHead, betaTip string) {
	x.t.Helper()
	featureHead = x.createMergedBranch(branch, "beta")
	betaTip = x.bareRev("refs/heads/beta")
	if betaTip == "" {
		x.t.Fatal("fixture beta missing after merge")
	}
	return featureHead, betaTip
}

func (x *promoteTestEnv) advanceMain(file, content, msg string) string {
	x.t.Helper()
	work := filepath.Join(x.t.TempDir(), "work-main-advance")
	x.mustRun("", "clone", "-q", x.bare, work)
	x.mustRun(work, "checkout", "-q", "main")
	x.commit(work, file, content, msg)
	head := strings.TrimSpace(x.mustRun(work, "rev-parse", "HEAD"))
	x.mustRun(work, "push", "-q", "origin", "HEAD:refs/heads/main")
	return head
}

func (x *promoteTestEnv) backmergeMainIntoBeta() {
	x.t.Helper()
	work := filepath.Join(x.t.TempDir(), "work-backmerge")
	x.mustRun("", "clone", "-q", x.bare, work)
	x.mustRun(work, "fetch", "-q", "origin")
	x.mustRun(work, "checkout", "-q", "-B", "beta", "origin/beta")
	x.mustRun(work, "merge", "-q", "--no-ff", "origin/main", "-m", "backmerge main into beta")
	x.mustRun(work, "push", "-q", "origin", "beta")
}

func TestPromoteRejectsNonGreenThenAllowsGreen(t *testing.T) {
	x := newPromoteTest(t)
	t.Setenv(EnvPromote, "1")
	feature, _ := x.createBetaWithFeature("feat/train-green")
	x.trains["train-1"] = TrainRecord{
		TrainID: "train-1", ChangeID: "chg-1", Repo: "owner/demo",
		Branch: "feat/train-green", HeadSHA: feature, State: "RUNNING",
	}

	// RED: non-GREEN is refused before any allow can be reported.
	status, body := x.postPromote("train-1")
	if status != http.StatusForbidden || body["code"] != string(CodeTrainNotGreen) {
		t.Fatalf("non-GREEN: status=%d body=%v", status, body)
	}
	deny := x.lastPromoteEvent("deny")
	if deny == nil || !strings.Contains(deny.Detail, "state=RUNNING") {
		t.Fatalf("non-GREEN deny audit missing: %+v", deny)
	}

	// GREEN: only the state changed; same train/head is now eligible.
	rec := x.trains["train-1"]
	rec.State = "GREEN"
	x.trains["train-1"] = rec
	status, body = x.postPromote("train-1")
	if status != http.StatusOK || body["ok"] != true || body["eligible"] != true {
		t.Fatalf("GREEN after red: status=%d body=%v", status, body)
	}
	if body["action"] != "prepare-only-no-push" || body["mode"] != "prepare-only" {
		t.Fatalf("promote must stay prepare-only/no push: %v", body)
	}
	if body["train_id"] != "train-1" || body["repo"] != "owner/demo.git" ||
		body["state"] != "GREEN" || body["head_sha"] != feature {
		t.Fatalf("GREEN response coordinates wrong: %v", body)
	}
	allow := x.lastPromoteEvent("allow")
	if allow == nil || allow.Result != "ok" || !strings.Contains(allow.Detail, "result=ok") {
		t.Fatalf("allow audit row missing: %+v", allow)
	}
	if allow.Actor != "admin" || allow.Op != OpPromote || allow.Scope != "train-1" {
		t.Fatalf("allow audit coordinates wrong: %+v", allow)
	}
}

func TestPromoteRejectsNonFastForwardThenAllowsAfterBackmerge(t *testing.T) {
	x := newPromoteTest(t)
	t.Setenv(EnvPromote, "1")
	feature, _ := x.createBetaWithFeature("feat/train-ff")
	x.trains["train-ff"] = TrainRecord{
		TrainID: "train-ff", ChangeID: "chg-ff", Repo: "owner/demo",
		Branch: "feat/train-ff", HeadSHA: feature, State: "GREEN",
	}

	// main advances past beta => main is not an ancestor of beta => not FF.
	mainTip := x.advanceMain("main-only.txt", "main-only\n", "main advances after beta")
	status, body := x.postPromote("train-ff")
	if status != http.StatusForbidden || body["code"] != string(CodeTrainNotFastForward) {
		t.Fatalf("non-FF: status=%d body=%v", status, body)
	}
	if !strings.Contains(body["hint"].(string), "fast-forward") {
		t.Fatalf("non-FF hint missing fast-forward prerequisite: %v", body)
	}

	// Executable FF prerequisite: backmerge main into beta.
	x.backmergeMainIntoBeta()
	betaAfter := x.bareRev("refs/heads/beta")
	status, body = x.postPromote("train-ff")
	if status != http.StatusOK || body["ok"] != true || body["eligible"] != true {
		t.Fatalf("after backmerge: status=%d body=%v", status, body)
	}
	if body["main"] != mainTip || body["beta"] != betaAfter || body["merge_base"] != mainTip {
		t.Fatalf("FF evidence wrong after backmerge: %v", body)
	}
}

func TestPromoteRejectsOutOfWhitelistThenAllowsWhitelistedRepo(t *testing.T) {
	x := newPromoteTest(t)
	t.Setenv(EnvPromote, "1")
	feature, _ := x.createBetaWithFeature("feat/train-repo")
	x.trains["train-repo"] = TrainRecord{
		TrainID: "train-repo", ChangeID: "chg-repo", Repo: "owner/other",
		Branch: "feat/train-repo", HeadSHA: feature, State: "GREEN",
	}

	status, body := x.postPromote("train-repo")
	if status != http.StatusForbidden || body["code"] != string(CodeRepoNotAllowed) {
		t.Fatalf("out-of-whitelist: status=%d body=%v", status, body)
	}

	// v1 whitelist is bridge-only; the same train becomes eligible only when
	// its repo binding is inside the fixture whitelist (owner/demo).
	rec := x.trains["train-repo"]
	rec.Repo = "owner/demo.git"
	x.trains["train-repo"] = rec
	status, body = x.postPromote("train-repo")
	if status != http.StatusOK || body["ok"] != true || body["repo"] != "owner/demo.git" {
		t.Fatalf("whitelisted repo: status=%d body=%v", status, body)
	}
}

func TestPromoteDefaultOffAndTrainIDOnlyContract(t *testing.T) {
	x := newPromoteTest(t)
	feature, _ := x.createBetaWithFeature("feat/train-off")
	x.trains["train-off"] = TrainRecord{
		TrainID: "train-off", ChangeID: "chg-off", Repo: "owner/demo",
		Branch: "feat/train-off", HeadSHA: feature, State: "GREEN",
	}

	// Default (env unset) is prepare-only OFF.
	status, body := x.postPromote("train-off")
	if status != http.StatusForbidden || body["code"] != string(CodePromoteDenied) {
		t.Fatalf("default off: status=%d body=%v", status, body)
	}
	// Explicit off token also denies.
	t.Setenv(EnvPromote, "off")
	status, body = x.postPromote("train-off")
	if status != http.StatusForbidden || body["code"] != string(CodePromoteDenied) {
		t.Fatalf("explicit off: status=%d body=%v", status, body)
	}
	t.Setenv(EnvPromote, "1")

	// Extra fields (repo/ref/head/etc.) are not accepted: train_id only.
	for _, raw := range []string{
		`{"train_id":"train-off","repo":"owner/demo"}`,
		`{"train_id":"train-off","ref":"refs/heads/feat/train-off"}`,
		`{"train_id":"train-off","expected_head":"` + feature + `"}`,
		`{}`,
		`{"train_id":"  "}`,
	} {
		status, body = x.postRaw(promotePath, raw)
		if status != http.StatusBadRequest || body["code"] != string(CodeBadRequest) {
			t.Fatalf("train_id-only contract raw=%s status=%d body=%v", raw, status, body)
		}
	}

	// Unknown train fails closed.
	t.Setenv(EnvPromote, "on")
	status, body = x.postPromote("train-does-not-exist")
	if status != http.StatusForbidden || body["code"] != string(CodePromoteDenied) {
		t.Fatalf("unknown train: status=%d body=%v", status, body)
	}
}

func TestPromoteAdminOnlyNotOnDataPlaneAndNoSecretLeak(t *testing.T) {
	x := newPromoteTest(t)
	t.Setenv(EnvPromote, "1")
	feature, _ := x.createBetaWithFeature("feat/train-plane")
	x.trains["train-plane"] = TrainRecord{
		TrainID: "train-plane", ChangeID: "chg-plane", Repo: "owner/demo",
		Branch: "feat/train-plane", HeadSHA: feature, State: "GREEN",
	}
	// Reachable on admin socket.
	status, _ := x.postPromote("train-plane")
	if status != http.StatusOK {
		t.Fatalf("admin promote status=%d", status)
	}
	// Never reachable on the data plane (stolen lane token gets 404).
	body := `{"train_id":"train-plane"}`
	resp, err := http.Post(x.relay.URL+promotePath, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("promote unexpectedly reachable on data plane: status=%d", resp.StatusCode)
	}
	// Non-loopback remote is untrusted even on AdminHandler.
	req := httptest.NewRequest(http.MethodPost, promotePath, strings.NewReader(body))
	req.RemoteAddr = "203.0.113.9:12345"
	rec := httptest.NewRecorder()
	x.server.AdminHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), string(CodeScopeExceeded)) {
		t.Fatalf("untrusted caller: status=%d body=%s", rec.Code, rec.Body.String())
	}
	raw, err := os.ReadFile(x.auditFn)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "upstream-secret-value-1234567890") || strings.Contains(string(raw), x.token) {
		t.Fatal("promote audit leaked a secret or capability token")
	}
}
