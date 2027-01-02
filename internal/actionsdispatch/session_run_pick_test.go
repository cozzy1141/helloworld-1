package actionsdispatch

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// S9 regression (2027-01-02 实测): same head_sha has a ci run (completed,
// no artifact) and a session run (session.yml); poll must pick the session
// run and wait for it, never report envelope missing from the ci run.
func TestPollPicksSessionRunOverCIRunSameHead(t *testing.T) {
	var polls atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case r.Method == http.MethodPut && strings.Contains(p, "/contents/tasks/"):
			w.WriteHeader(201)
			fmt.Fprint(w, `{"commit":{"sha":"ce6e7f0head"}}`)
		case strings.Contains(p, "/actions/runs") && !strings.HasSuffix(p, "/artifacts"):
			n := polls.Add(1)
			sessionStatus := "in_progress"
			if n >= 2 {
				sessionStatus = "completed"
			}
			fmt.Fprintf(w, `{"workflow_runs":[
				{"id":111,"name":"ci","path":".github/workflows/ci.yml","status":"completed","conclusion":"success","head_sha":"ce6e7f0head","html_url":"https://example/run/111"},
				{"id":222,"name":"session","path":".github/workflows/session.yml","status":%q,"conclusion":"success","head_sha":"ce6e7f0head","html_url":"https://example/run/222"}]}`, sessionStatus)
		case p == "/repos/cozzy1141/helloworld-1/actions/runs/222/artifacts":
			fmt.Fprint(w, `{"artifacts":[{"id":7,"name":"session-envelope","archive_download_url":"http://`+r.Host+`/dl/7"}]}`)
		case strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"artifacts":[]}`)
		case p == "/dl/7":
			var buf bytes.Buffer
			zw := zip.NewWriter(&buf)
			fw, _ := zw.Create("envelope.json")
			fmt.Fprint(fw, `{"task_id":"task-s9","verdict":"done"}`)
			_ = zw.Close()
			_, _ = w.Write(buf.Bytes())
		default:
			w.WriteHeader(404)
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	store := NewStore(filepath.Join(t.TempDir(), "a.json"))
	acct, _ := store.Add(testAccount("cozzy1141"))
	d := &Dispatcher{Store: store, GitHubBase: srv.URL, PollInterval: time.Millisecond, MaxPolls: 10,
		ResolveToken: func(ctx context.Context, ref, repo, branch string) (string, error) { return "tok", nil }}
	res, err := d.DispatchTo(context.Background(), acct.ID, "task-s9-dispatch", "task-s9", "book")
	if err != nil {
		t.Fatal(err)
	}
	if res.RunID != 222 || res.Verdict != "done" {
		t.Fatalf("picked wrong run: %+v (want session run 222 verdict done)", res)
	}
	if polls.Load() < 2 {
		t.Fatalf("polls=%d: returned ci run before session completed", polls.Load())
	}
}

func TestPickSessionRunTable(t *testing.T) {
	ci := workflowRun{ID: 1, Name: "ci", Path: ".github/workflows/ci.yml", Status: "completed", HeadSHA: "h"}
	sessDone := workflowRun{ID: 2, Name: "session", Path: ".github/workflows/session.yml", Status: "completed", HeadSHA: "h"}
	sessRun := sessDone
	sessRun.Status = "in_progress"
	unknown := workflowRun{ID: 3, Status: "completed", HeadSHA: "h"}
	byName := workflowRun{ID: 4, Name: "session", Status: "completed", HeadSHA: "h"}
	wrong := sessDone
	wrong.HeadSHA = "other"
	cases := []struct {
		runs []workflowRun
		want int64
		ok   bool
	}{
		{[]workflowRun{ci}, 0, false},
		{[]workflowRun{ci, sessRun}, 0, false},
		{[]workflowRun{ci, sessDone}, 2, true},
		{[]workflowRun{sessDone, ci}, 2, true},
		{[]workflowRun{unknown}, 3, true},
		{[]workflowRun{ci, unknown}, 0, false},
		{[]workflowRun{byName}, 4, true},
		{[]workflowRun{wrong}, 0, false},
		{nil, 0, false},
	}
	for i, tc := range cases {
		got, ok := pickSessionRun(tc.runs, "h")
		if ok != tc.ok || (ok && got.ID != tc.want) {
			t.Errorf("case %d: got %+v ok=%v want id=%d ok=%v", i, got, ok, tc.want, tc.ok)
		}
	}
}
