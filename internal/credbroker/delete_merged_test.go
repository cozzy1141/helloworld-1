package credbroker

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type deleteMergedTestEnv struct {
	*e2e
	admin    *httptest.Server
	adminURL string
}

func newDeleteMergedTest(t *testing.T) *deleteMergedTestEnv {
	t.Helper()
	e := newE2E(t, defaultE2EGrants())
	// Same package test seam: point the v1 whitelist at this fake fixture's
	// repo/entry. Production defaults to stickland1101/bridge -> git/github.
	e.server.DeleteMerged.whitelist = map[string]string{"owner/demo": "git/test"}
	admin := httptest.NewServer(e.server.AdminHandler())
	t.Cleanup(admin.Close)
	return &deleteMergedTestEnv{e2e: e, admin: admin, adminURL: admin.URL}
}

func (x *deleteMergedTestEnv) createBranch(branch string) string {
	x.t.Helper()
	work := filepath.Join(x.t.TempDir(), "work-unmerged")
	x.mustRun("", "clone", "-q", x.bare, work)
	x.mustRun(work, "checkout", "-q", "-b", branch)
	x.commit(work, "file-"+strings.ReplaceAll(branch, "/", "-")+".txt", "content\n", "commit "+branch)
	head := strings.TrimSpace(x.mustRun(work, "rev-parse", "HEAD"))
	x.mustRun(work, "push", "-q", "origin", "HEAD:refs/heads/"+branch)
	return head
}

func (x *deleteMergedTestEnv) createMergedBranch(branch, target string) string {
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

func (x *deleteMergedTestEnv) post(req deleteMergedRequest) (int, map[string]any) {
	x.t.Helper()
	body, err := json.Marshal(req)
	if err != nil {
		x.t.Fatal(err)
	}
	resp, err := http.Post(x.adminURL+deleteMergedPath, "application/json", bytes.NewReader(body))
	if err != nil {
		x.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		x.t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		x.t.Fatalf("response is not JSON: %v: %s", err, raw)
	}
	return resp.StatusCode, out
}

func (x *deleteMergedTestEnv) lastDeleteMergedEvent(decision string) *Event {
	x.t.Helper()
	evs := x.events()
	for i := len(evs) - 1; i >= 0; i-- {
		if evs[i].Event == "use.delete-merged" && evs[i].Decision == decision {
			return &evs[i]
		}
	}
	return nil
}

func TestDeleteMergedNonAncestorAndHeadChangedDeny(t *testing.T) {
	x := newDeleteMergedTest(t)

	// 1. Non-ancestor: branch exists, head matches the supplied expected_head,
	// but it was never merged into main or beta => deny and keep the ref.
	unmergedHead := x.createBranch("fix/unmerged")
	status, body := x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/unmerged", ExpectedHead: unmergedHead,
	})
	if status != http.StatusForbidden || body["code"] != string(CodeDeleteDenied) {
		t.Fatalf("non-ancestor: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/unmerged"); got != unmergedHead {
		t.Fatalf("non-ancestor branch was deleted: got %q want %q", got, unmergedHead)
	}
	ev := x.lastDeleteMergedEvent("deny")
	if ev == nil || ev.Ref != "refs/heads/fix/unmerged" || !strings.Contains(ev.Detail, "head="+unmergedHead) {
		t.Fatalf("non-ancestor audit row missing evidence: %+v", ev)
	}

	// 2. Head changed: merged branch, but expected_head is an older/different
	// commit => stale-base deny and keep the ref.
	mergedHead := x.createMergedBranch("fix/head-changed", "main")
	staleExpected := x.bareRev("refs/heads/main")
	if staleExpected == mergedHead {
		t.Fatalf("fixture expected distinct merge commit")
	}
	status, body = x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Ref: "refs/heads/fix/head-changed", ExpectedHead: staleExpected,
	})
	if status != http.StatusConflict || body["code"] != string(CodeStaleBase) {
		t.Fatalf("head-changed: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/head-changed"); got != mergedHead {
		t.Fatalf("head-changed branch was deleted: got %q want %q", got, mergedHead)
	}
	ev = x.lastDeleteMergedEvent("deny")
	if ev == nil || !strings.Contains(ev.Detail, "head="+mergedHead) || !strings.Contains(ev.Detail, "expected="+staleExpected) {
		t.Fatalf("head-changed audit row missing head/expected: %+v", ev)
	}
}

func TestDeleteMergedProtectedAndUnknownDeny(t *testing.T) {
	x := newDeleteMergedTest(t)

	// Merge a real fix branch into beta so beta exists and is otherwise a
	// normal branch; deleting beta itself must still be denied as protected.
	x.createMergedBranch("fix/seed-for-beta", "beta")
	betaTip := x.bareRev("refs/heads/beta")
	if betaTip == "" {
		t.Fatal("fixture beta missing")
	}
	status, body := x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "beta", ExpectedHead: betaTip,
	})
	if status != http.StatusForbidden || body["code"] != string(CodeDeleteDenied) {
		t.Fatalf("protected: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/beta"); got != betaTip {
		t.Fatalf("protected beta was modified: got %q want %q", got, betaTip)
	}

	// Missing expected_head is an UNKNOWN registered/passed head => deny.
	status, body = x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/seed-for-beta",
	})
	if status != http.StatusForbidden || body["code"] != string(CodeDeleteDenied) {
		t.Fatalf("missing expected_head: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/seed-for-beta"); got == "" {
		t.Fatal("missing-expected branch was deleted")
	}

	// A repo outside the v1 whitelist is refused even with matching fields.
	status, body = x.post(deleteMergedRequest{
		Mode: "manual", Repo: "other/repo", Branch: "fix/seed-for-beta", ExpectedHead: betaTip,
	})
	if status != http.StatusForbidden || body["code"] != string(CodeRepoNotAllowed) {
		t.Fatalf("repo whitelist: status=%d body=%v", status, body)
	}
}

func TestDeleteMergedAutoNoTrainsFailClosed(t *testing.T) {
	x := newDeleteMergedTest(t)
	for _, req := range []deleteMergedRequest{
		{},
		{ChangeID: "chg-batch0", TrainID: "train-batch0"},
		{Mode: "auto", ChangeID: "chg-batch0"},
	} {
		status, body := x.post(req)
		if status != http.StatusForbidden || body["code"] != string(CodeDeleteDenied) {
			t.Fatalf("auto no-trains fail-closed: req=%+v status=%d body=%v", req, status, body)
		}
		if hint, _ := body["hint"].(string); !strings.Contains(hint, "trains") {
			t.Fatalf("auto no-trains hint should name trains fail-closed reason: %v", body)
		}
	}
	ev := x.lastDeleteMergedEvent("deny")
	if ev == nil || !strings.Contains(ev.Detail, "mode=auto") {
		t.Fatalf("auto deny audit row missing: %+v", ev)
	}
}

func TestDeleteMergedSuccessIdempotentAuditAndSwitchOff(t *testing.T) {
	x := newDeleteMergedTest(t)

	head := x.createMergedBranch("fix/delete-ok", "beta")
	status, body := x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo.git", Branch: "fix/delete-ok", ExpectedHead: head,
	})
	if status != http.StatusOK || body["ok"] != true || body["deleted"] != true {
		t.Fatalf("delete success: status=%d body=%v", status, body)
	}
	if body["ancestor_of"] != "beta" || body["head"] != head || body["merge_base"] == "" {
		t.Fatalf("delete response missing ancestry evidence: %v", body)
	}
	if got := x.bareRev("refs/heads/fix/delete-ok"); got != "" {
		t.Fatalf("branch still present after delete: %q", got)
	}

	allow := x.lastDeleteMergedEvent("allow")
	if allow == nil {
		t.Fatal("missing allow audit row")
	}
	if allow.Actor != "admin" || allow.Repo != "owner/demo.git" || allow.Ref != "refs/heads/fix/delete-ok" ||
		allow.Result != "ok" {
		t.Fatalf("allow audit row wrong coordinates: %+v", allow)
	}
	for _, want := range []string{
		"branch=refs/heads/fix/delete-ok", "head=" + head, "expected=" + head,
		"ancestry=ancestor-of-beta:base-", "result=ok",
	} {
		if !strings.Contains(allow.Detail, want) {
			t.Fatalf("allow audit detail missing %q: %s", want, allow.Detail)
		}
	}

	// Repeat delete is idempotent success and writes another audit row.
	status, body = x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/delete-ok", ExpectedHead: head,
	})
	if status != http.StatusOK || body["ok"] != true || body["deleted"] != false || body["already_deleted"] != true {
		t.Fatalf("repeat delete: status=%d body=%v", status, body)
	}
	repeat := x.lastDeleteMergedEvent("allow")
	if repeat == nil || repeat.Result != "already-absent" {
		t.Fatalf("repeat delete audit row missing: %+v", repeat)
	}

	// A branch merged into main (not beta) is also proven and deleted.
	mainHead := x.createMergedBranch("fix/delete-main-ok", "main")
	status, body = x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/delete-main-ok", ExpectedHead: mainHead,
	})
	if status != http.StatusOK || body["ok"] != true || body["deleted"] != true || body["ancestor_of"] != "main" {
		t.Fatalf("delete main-merged success: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/delete-main-ok"); got != "" {
		t.Fatalf("main-merged branch still present after delete: %q", got)
	}

	// Escape switch off denies before touching upstream, even for a merged
	// branch whose head matches expected_head.
	otherHead := x.createMergedBranch("fix/switch-off", "main")
	t.Setenv(EnvDeleteMerged, "off")
	status, body = x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/switch-off", ExpectedHead: otherHead,
	})
	if status != http.StatusForbidden || body["code"] != string(CodeDeleteDenied) {
		t.Fatalf("switch off: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/switch-off"); got != otherHead {
		t.Fatalf("switch off deleted branch: got %q want %q", got, otherHead)
	}
	offEv := x.lastDeleteMergedEvent("deny")
	if offEv == nil || !strings.Contains(offEv.Detail, "result=denied") {
		t.Fatalf("switch off deny audit row missing: %+v", offEv)
	}

	// Audit log must never contain the upstream secret or any capability token.
	raw, err := os.ReadFile(x.auditFn)
	if err != nil {
		t.Fatal(err)
	}
	auditText := string(raw)
	if strings.Contains(auditText, "upstream-secret-value-1234567890") || strings.Contains(auditText, x.token) {
		t.Fatal("audit log leaked a secret or capability token")
	}
}

func TestDeleteMergedAdminOnlyNotOnDataPlane(t *testing.T) {
	x := newDeleteMergedTest(t)
	body := bytes.NewBufferString(`{"mode":"manual","repo":"owner/demo","branch":"fix/x","expected_head":"` + strings.Repeat("a", 40) + `"}`)
	resp, err := http.Post(x.relay.URL+deleteMergedPath, "application/json", body)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	// DataHandler has no delete-merged route; a lane token/request gets 404,
	// never the admin endpoint.
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("delete-merged unexpectedly reachable on data plane: status=%d", resp.StatusCode)
	}
}

func TestDeleteMergedTransientBackoff(t *testing.T) {
	x := newDeleteMergedTest(t)
	// Stop the upstream so ls-remote fails transiently. The first request
	// returns upstream-error with Retry-After; the immediate retry is refused
	// by the in-memory cooldown without another upstream call.
	x.upstrm.Close()
	req := deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/transient", ExpectedHead: strings.Repeat("a", 40),
	}
	status, body := x.post(req)
	if status != http.StatusBadGateway || body["code"] != string(CodeUpstreamError) {
		t.Fatalf("transient first failure: status=%d body=%v", status, body)
	}
	if _, ok := body["retry_after_s"]; !ok {
		t.Fatalf("transient failure missing retry_after_s: %v", body)
	}
	status, body = x.post(req)
	if status != http.StatusBadGateway || body["code"] != string(CodeUpstreamError) {
		t.Fatalf("transient backoff retry: status=%d body=%v", status, body)
	}
	if hint, _ := body["hint"].(string); !strings.Contains(hint, "backoff") {
		t.Fatalf("transient retry did not hit backoff: %v", body)
	}
}

func TestDeleteMergedTrustedCallerOnly(t *testing.T) {
	x := newDeleteMergedTest(t)
	body := bytes.NewBufferString(`{"mode":"manual","repo":"owner/demo","branch":"fix/x","expected_head":"` + strings.Repeat("a", 40) + `"}`)
	req := httptest.NewRequest(http.MethodPost, deleteMergedPath, body)
	req.RemoteAddr = "203.0.113.9:12345"
	rec := httptest.NewRecorder()
	x.server.AdminHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("untrusted remote: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), string(CodeScopeExceeded)) {
		t.Fatalf("untrusted remote denial code missing: %s", rec.Body.String())
	}
}

// --- propose (shadow) endpoint fixtures -------------------------------------
//
// The propose endpoint is the read-only shadow of delete-merged: it must grade
// the same request with the same gates but never delete or advance any ref.

func (x *deleteMergedTestEnv) postPropose(req deleteMergedRequest) (int, map[string]any) {
	x.t.Helper()
	body, err := json.Marshal(req)
	if err != nil {
		x.t.Fatal(err)
	}
	resp, err := http.Post(x.adminURL+"/v1/delete-merged/propose", "application/json", bytes.NewReader(body))
	if err != nil {
		x.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		x.t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		x.t.Fatalf("propose response is not JSON: %v: %s", err, raw)
	}
	return resp.StatusCode, out
}

func (x *deleteMergedTestEnv) lastProposeEvent() *Event {
	x.t.Helper()
	evs := x.events()
	for i := len(evs) - 1; i >= 0; i-- {
		if evs[i].Event == "use.propose-delete" {
			return &evs[i]
		}
	}
	return nil
}

func (x *deleteMergedTestEnv) countExecuteEvents() int {
	x.t.Helper()
	n := 0
	for _, ev := range x.events() {
		if ev.Event == "use.delete-merged" {
			n++
		}
	}
	return n
}

func TestProposeDeleteEligibleNeverDeletesAndMatchesExecute(t *testing.T) {
	x := newDeleteMergedTest(t)
	head := x.createMergedBranch("fix/propose-merged", "beta")

	status, body := x.postPropose(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/propose-merged", ExpectedHead: head,
	})
	if status != http.StatusOK || body["ok"] != true || body["propose"] != true ||
		body["grade"] != "eligible" || body["would_delete"] != true {
		t.Fatalf("propose eligible: status=%d body=%v", status, body)
	}
	if body["head"] != head || body["ancestor_of"] != "beta" || body["merge_base"] == "" {
		t.Fatalf("propose eligible missing evidence: %v", body)
	}
	// Zero deletion: the ref is untouched and no execute audit row was written.
	if got := x.bareRev("refs/heads/fix/propose-merged"); got != head {
		t.Fatalf("propose deleted the branch: got %q want %q", got, head)
	}
	if n := x.countExecuteEvents(); n != 0 {
		t.Fatalf("propose wrote %d use.delete-merged audit rows, want 0", n)
	}
	ev := x.lastProposeEvent()
	if ev == nil || ev.Op != "propose-delete" || ev.Decision != "propose" || ev.Result != "eligible" {
		t.Fatalf("propose audit row missing/wrong: %+v", ev)
	}

	// The shadow verdict is honest: the real execute path then deletes it.
	status, body = x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/propose-merged", ExpectedHead: head,
	})
	if status != http.StatusOK || body["deleted"] != true {
		t.Fatalf("execute after eligible propose: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/propose-merged"); got != "" {
		t.Fatalf("execute did not delete: %q", got)
	}

	// After the delete, propose grades the idempotent already-absent case and
	// still performs no mutation.
	status, body = x.postPropose(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/propose-merged", ExpectedHead: head,
	})
	if status != http.StatusOK || body["grade"] != "already-absent" || body["would_delete"] != false {
		t.Fatalf("propose already-absent: status=%d body=%v", status, body)
	}
}

func TestProposeDeleteGradesUnmergedStaleProtected(t *testing.T) {
	x := newDeleteMergedTest(t)

	unmerged := x.createBranch("fix/propose-unmerged")
	status, body := x.postPropose(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/propose-unmerged", ExpectedHead: unmerged,
	})
	if status != http.StatusForbidden || body["grade"] != "not-merged" || body["would_delete"] != false ||
		body["code"] != string(CodeDeleteDenied) {
		t.Fatalf("propose unmerged: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/propose-unmerged"); got != unmerged {
		t.Fatalf("propose unmerged changed the ref: got %q want %q", got, unmerged)
	}

	merged := x.createMergedBranch("fix/propose-stale", "main")
	stale := x.bareRev("refs/heads/main")
	if stale == merged {
		t.Fatal("fixture expected a distinct main tip")
	}
	status, body = x.postPropose(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/propose-stale", ExpectedHead: stale,
	})
	if status != http.StatusConflict || body["grade"] != "stale-head" || body["code"] != string(CodeStaleBase) {
		t.Fatalf("propose stale: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/propose-stale"); got != merged {
		t.Fatalf("propose stale changed the ref: got %q want %q", got, merged)
	}

	betaTip := x.bareRev("refs/heads/main")
	x.mustRun(x.bare, "update-ref", "refs/heads/beta", betaTip)
	status, body = x.postPropose(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "beta", ExpectedHead: betaTip,
	})
	if status != http.StatusForbidden || body["grade"] != "protected" || body["code"] != string(CodeDeleteDenied) {
		t.Fatalf("propose protected: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/beta"); got != betaTip {
		t.Fatalf("propose protected changed beta: got %q want %q", got, betaTip)
	}
}

func TestProposeDeleteRefusedUnknownHasNoSideEffects(t *testing.T) {
	x := newDeleteMergedTest(t)
	head := x.createMergedBranch("fix/propose-refused", "main")

	status, body := x.postPropose(deleteMergedRequest{
		Mode: "manual", Repo: "other/repo", Branch: "fix/propose-refused", ExpectedHead: head,
	})
	if status != http.StatusForbidden || body["grade"] != "refused" || body["code"] != string(CodeRepoNotAllowed) {
		t.Fatalf("propose whitelist: status=%d body=%v", status, body)
	}
	status, body = x.postPropose(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/propose-refused",
	})
	if status != http.StatusForbidden || body["grade"] != "refused" || body["code"] != string(CodeDeleteDenied) {
		t.Fatalf("propose missing expected_head: status=%d body=%v", status, body)
	}
	status, body = x.postPropose(deleteMergedRequest{Mode: "bogus"})
	if status != http.StatusBadRequest || body["grade"] != "refused" || body["code"] != string(CodeBadRequest) {
		t.Fatalf("propose bad mode: status=%d body=%v", status, body)
	}

	// Switch off refuses before any upstream read, exactly like execute.
	x.upstrm.Close()
	t.Setenv(EnvDeleteMerged, "off")
	status, body = x.postPropose(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/propose-refused", ExpectedHead: head,
	})
	if status != http.StatusForbidden || body["grade"] != "refused" || body["code"] != string(CodeDeleteDenied) {
		t.Fatalf("propose switch off: status=%d body=%v", status, body)
	}
	if hint, _ := body["hint"].(string); !strings.Contains(hint, EnvDeleteMerged) {
		t.Fatalf("propose switch off hint should name the switch: %v", body)
	}
	t.Setenv(EnvDeleteMerged, "on")

	// Unreadable upstream is UNKNOWN. Propose must not poison the execute
	// cooldown: a second propose still reaches upstream instead of backoff.
	for i := 0; i < 2; i++ {
		status, body = x.postPropose(deleteMergedRequest{
			Mode: "manual", Repo: "owner/demo", Branch: "fix/propose-refused", ExpectedHead: head,
		})
		if status != http.StatusBadGateway || body["grade"] != "unknown" || body["code"] != string(CodeUpstreamError) {
			t.Fatalf("propose unknown #%d: status=%d body=%v", i, status, body)
		}
		if hint, _ := body["hint"].(string); strings.Contains(hint, "backoff") {
			t.Fatalf("propose #%d hit execute backoff: %v", i, body)
		}
	}
	if dny := x.server.DeleteMerged.backoffDenial("owner/demo.git", "refs/heads/fix/propose-refused"); dny != nil {
		t.Fatalf("propose recorded an execute backoff: %+v", dny)
	}
	if got := x.bareRev("refs/heads/fix/propose-refused"); got != head {
		t.Fatalf("propose unknown changed the ref: got %q want %q", got, head)
	}
}

func TestProposeDeleteAdminOnlyAndTrustedCaller(t *testing.T) {
	x := newDeleteMergedTest(t)
	reqBody := `{"mode":"manual","repo":"owner/demo","branch":"fix/x","expected_head":"` + strings.Repeat("a", 40) + `"}`

	resp, err := http.Post(x.relay.URL+"/v1/delete-merged/propose", "application/json", strings.NewReader(reqBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("propose unexpectedly reachable on data plane: status=%d", resp.StatusCode)
	}

	req := httptest.NewRequest(http.MethodPost, "/v1/delete-merged/propose", strings.NewReader(reqBody))
	req.RemoteAddr = "203.0.113.9:12345"
	rec := httptest.NewRecorder()
	x.server.AdminHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), string(CodeScopeExceeded)) {
		t.Fatalf("propose untrusted remote: status=%d body=%s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/v1/delete-merged/propose", nil)
	req.RemoteAddr = "127.0.0.1:12345"
	rec = httptest.NewRecorder()
	x.server.AdminHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), string(CodeMethodNotAllowed)) {
		t.Fatalf("propose GET: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Allow") != http.MethodPost {
		t.Fatalf("propose GET Allow header = %q", rec.Header().Get("Allow"))
	}
}
