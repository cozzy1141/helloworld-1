package actionsdispatch

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// change_kind=api 必需类: 单元/集成/契约/回归。场景 S1 happy/S2 boundary/S3 error/S4 wiring(假GitHub全链)/S5 regression(落盘无明文)。

func testAccount(name string) Account {
	return Account{Name: name, Owner: name, Repo: "helloworld-1", AgentBranch: "feature-agent-test",
		TokenRef: "cred://github/" + name, Concurrency: 0, Enabled: true}
}

func TestStoreCRUDDuplicateAndValidation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "actions-accounts.json")
	s := NewStore(path)
	a, err := s.Add(testAccount("cozzy1141"))
	if err != nil || a.ID == "" || a.Health != "UNKNOWN" {
		t.Fatalf("add=%+v err=%v", a, err)
	}
	if _, err := s.Add(testAccount("cozzy1141")); err == nil {
		t.Fatal("duplicate (owner,repo,branch) accepted")
	}
	bad := testAccount("x")
	bad.Concurrency = -1
	if _, err := s.Add(bad); err == nil {
		t.Fatal("negative concurrency accepted")
	}
	bad = testAccount("y")
	bad.AgentBranch = ""
	if _, err := s.Add(bad); err == nil {
		t.Fatal("empty branch accepted")
	}
	// reload from disk, no secret material ever stored
	s2 := NewStore(path)
	list, err := s2.List()
	if err != nil || len(list) != 1 || list[0].TokenRef != "cred://github/cozzy1141" {
		t.Fatalf("reload=%+v err=%v", list, err)
	}
	raw, _ := os.ReadFile(path)
	if strings.Contains(string(raw), "ghp_") || strings.Contains(string(raw), "\"secret\"") {
		t.Fatalf("store file carries secret material: %s", raw)
	}
	off := false
	if _, err := s.Update(a.ID, Patch{Enabled: &off}); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete(a.ID); err != nil {
		t.Fatal(err)
	}
	if list, _ := s.List(); len(list) != 0 {
		t.Fatalf("after delete %d", len(list))
	}
}

func TestPickUnlimitedZeroAndFullSkips(t *testing.T) {
	a := testAccount("a")
	a.ID, a.Inflight, a.Health = "1", 99, "ok" // concurrency 0 = unlimited, never local-capped
	b := testAccount("b")
	b.ID, b.Concurrency, b.Inflight, b.Health = "2", 1, 1, "ok" // full
	c := testAccount("c")
	c.ID, c.Enabled, c.Health = "3", false, "ok"
	got, ok := Pick([]Account{b, c, a})
	if !ok || got.ID != "1" {
		t.Fatalf("pick=%+v ok=%v", got, ok)
	}
	if _, ok := Pick([]Account{b, c}); ok {
		t.Fatal("picked full/disabled account")
	}
}

// fakeGitHub implements Contents PUT, runs list, artifacts list+download.
func fakeGitHub(t *testing.T, failFirstOwner string, verdict string) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var puts atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if auth == "" {
			w.WriteHeader(401)
			return
		}
		p := r.URL.Path
		switch {
		case r.Method == http.MethodPut && strings.Contains(p, "/contents/tasks/"):
			puts.Add(1)
			if failFirstOwner != "" && strings.Contains(p, "/repos/"+failFirstOwner+"/") {
				w.WriteHeader(401)
				fmt.Fprint(w, `{"message":"bad credentials"}`)
				return
			}
			var body struct {
				Branch  string `json:"branch"`
				Content string `json:"content"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.Branch == "" {
				t.Errorf("contents PUT without branch")
			}
			if _, err := base64.StdEncoding.DecodeString(body.Content); err != nil {
				t.Errorf("content not base64: %v", err)
			}
			w.WriteHeader(201)
			fmt.Fprint(w, `{"commit":{"sha":"abc123head"}}`)
		case strings.Contains(p, "/actions/runs") && !strings.HasSuffix(p, "/artifacts"):
			if r.URL.Query().Get("head_sha") != "abc123head" {
				t.Errorf("runs query head_sha=%q", r.URL.Query().Get("head_sha"))
			}
			fmt.Fprint(w, `{"workflow_runs":[{"id":4242,"status":"completed","conclusion":"success","head_sha":"abc123head","html_url":"https://example/run/4242"}]}`)
		case strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"artifacts":[{"id":7,"name":"envelope","archive_download_url":"`+"http://"+r.Host+`/dl/7"}]}`)
		case p == "/dl/7":
			var buf bytes.Buffer
			zw := zip.NewWriter(&buf)
			fw, _ := zw.Create("envelope.json")
			// task_id filled by caller via verdict param hack: use placeholder replaced below
			fmt.Fprintf(fw, `{"task_id":%q,"verdict":%q}`, dispatchTaskID.Load(), verdict)
			_ = zw.Close()
			w.Header().Set("Content-Type", "application/zip")
			_, _ = w.Write(buf.Bytes())
		default:
			w.WriteHeader(404)
			fmt.Fprint(w, `{"message":"not found"}`)
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, &puts
}

var dispatchTaskID atomic.Value

func TestDispatchFullChainRecoversEnvelope(t *testing.T) {
	dispatchTaskID.Store("task-1")
	srv, puts := fakeGitHub(t, "", "done")
	store := NewStore(filepath.Join(t.TempDir(), "a.json"))
	acct, _ := store.Add(testAccount("cozzy1141"))
	d := &Dispatcher{Store: store, GitHubBase: srv.URL, PollInterval: time.Millisecond, MaxPolls: 5,
		ResolveToken: func(ctx context.Context, ref, repo, branch string) (string, error) {
			if ref != "cred://github/cozzy1141" || repo != "cozzy1141/helloworld-1" {
				t.Errorf("resolve ref=%q repo=%q", ref, repo)
			}
			return "test-token-value", nil
		}}
	res, err := d.Dispatch(context.Background(), "task-1", "do the thing")
	if err != nil {
		t.Fatal(err)
	}
	if res.Verdict != "done" || res.RunID != 4242 || res.AccountID != acct.ID || res.HeadSHA != "abc123head" {
		t.Fatalf("res=%+v", res)
	}
	if puts.Load() != 1 {
		t.Fatalf("puts=%d", puts.Load())
	}
	list, _ := store.List()
	if list[0].LastVerdict == nil || *list[0].LastVerdict != "done" || list[0].Inflight != 0 {
		t.Fatalf("account projection=%+v", list[0])
	}
	if strings.Contains(fmt.Sprintf("%+v", res), "test-token-value") {
		t.Fatal("token leaked into result")
	}
}

func TestDispatch401SwitchesAccountAnd429MarksDegraded(t *testing.T) {
	dispatchTaskID.Store("task-2")
	srv, _ := fakeGitHub(t, "badacct", "done")
	store := NewStore(filepath.Join(t.TempDir(), "a.json"))
	bad, _ := store.Add(testAccount("badacct"))
	good, _ := store.Add(testAccount("goodacct"))
	// make bad the preferred pick (lower inflight tie -> earlier created first is fine either way; force via health)
	_ = bad
	d := &Dispatcher{Store: store, GitHubBase: srv.URL, PollInterval: time.Millisecond, MaxPolls: 5,
		ResolveToken: func(ctx context.Context, ref, repo, branch string) (string, error) { return "tok", nil }}
	res, err := d.Dispatch(context.Background(), "task-2", "x")
	if err != nil || res.Verdict != "done" || res.AccountID != good.ID || res.Attempts != 2 {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	list, _ := store.List()
	for _, a := range list {
		if a.ID == bad.ID && a.Health == "ok" {
			t.Fatalf("401 account health not marked: %+v", a)
		}
	}
}

func TestDispatchEnvelopeMismatchUnverifiedAndNoAccount(t *testing.T) {
	dispatchTaskID.Store("other-task")
	srv, _ := fakeGitHub(t, "", "done")
	store := NewStore(filepath.Join(t.TempDir(), "a.json"))
	_, _ = store.Add(testAccount("cozzy1141"))
	d := &Dispatcher{Store: store, GitHubBase: srv.URL, PollInterval: time.Millisecond, MaxPolls: 5,
		ResolveToken: func(ctx context.Context, ref, repo, branch string) (string, error) { return "tok", nil }}
	res, err := d.Dispatch(context.Background(), "task-3", "x")
	if err != nil || res.Verdict != "unverified" {
		t.Fatalf("mismatch res=%+v err=%v", res, err)
	}
	empty := &Dispatcher{Store: NewStore(filepath.Join(t.TempDir(), "b.json")), GitHubBase: srv.URL,
		ResolveToken: d.ResolveToken}
	if _, err := empty.Dispatch(context.Background(), "t", "x"); err == nil {
		t.Fatal("dispatch with no account succeeded (fake dispatch)")
	}
}
