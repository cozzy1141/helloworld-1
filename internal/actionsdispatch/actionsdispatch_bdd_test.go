package actionsdispatch

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// actions-bdd-machine S4 wiring / S5 regression (legacy 不拦, 保 S9).
// change_kind=infra 必需集成/验收/回归: 假 GitHub 全链 Dispatch 判定。

var bddEnvelope atomic.Value // string: envelope.json 全文

func fakeGitHubBDD(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case r.Method == http.MethodPut && strings.Contains(p, "/contents/tasks/"):
			w.WriteHeader(201)
			fmt.Fprint(w, `{"commit":{"sha":"bddhead123"}}`)
		case strings.Contains(p, "/actions/runs") && !strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"workflow_runs":[{"id":777,"status":"completed","conclusion":"success","head_sha":"bddhead123","html_url":"https://example/run/777"}]}`)
		case strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"artifacts":[{"id":9,"name":"session-row-1","archive_download_url":"`+"http://"+r.Host+`/dl/9"}]}`)
		case p == "/dl/9":
			var buf bytes.Buffer
			zw := zip.NewWriter(&buf)
			fw, _ := zw.Create("envelope.json")
			fmt.Fprint(fw, bddEnvelope.Load().(string))
			_ = zw.Close()
			w.Header().Set("Content-Type", "application/zip")
			_, _ = w.Write(buf.Bytes())
		default:
			w.WriteHeader(404)
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func dispatchBDD(t *testing.T, taskBook, envelope string) Result {
	t.Helper()
	bddEnvelope.Store(envelope)
	srv := fakeGitHubBDD(t)
	store := NewStore(filepath.Join(t.TempDir(), "a.json"))
	if _, err := store.Add(testAccount("cozzy1141")); err != nil {
		t.Fatal(err)
	}
	d := &Dispatcher{Store: store, GitHubBase: srv.URL,
		PollInterval: time.Millisecond, MaxPolls: 5,
		ResolveToken: func(ctx context.Context, ref, repo, branch string) (string, error) {
			return "tok", nil
		}}
	res, err := d.Dispatch(context.Background(), "row-1", taskBook)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func bddEnvJSON(t *testing.T, fields map[string]any) string {
	t.Helper()
	base := map[string]any{"task_id": "row-1", "verdict": "done",
		"scenario_ref": "scenarios/row-1.scenarios.json",
		"scenario_count": 8, "trace_coverage": 100.0,
		"then_hash": "abc123", "author": "bdd-author",
		"executor": "pi-executor"}
	for k, v := range fields {
		if v == nil {
			delete(base, k)
		} else {
			base[k] = v
		}
	}
	raw, err := json.Marshal(base)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

const bddTaskBook = "---\ntask_id: row-1\nphase: green\n" +
	"scenario_ref: scenarios/row-1.scenarios.json\n" +
	"then_hash: abc123\nchange_kind: infra\n" +
	"scenario_author: bdd-author\nexecutor: pi-executor\n---\ndo it\n"

func TestBDDGateFullCoverageDone(t *testing.T) {
	res := dispatchBDD(t, bddTaskBook, bddEnvJSON(t, nil))
	if res.Verdict != "done" {
		t.Fatalf("full bdd done downgraded: %+v", res)
	}
}

func TestBDDGatePartialCoverageUnverified(t *testing.T) {
	res := dispatchBDD(t, bddTaskBook,
		bddEnvJSON(t, map[string]any{"trace_coverage": 50.0}))
	if res.Verdict != "unverified" || !strings.Contains(res.Detail, "bdd gate") {
		t.Fatalf("partial coverage must unverified+bdd gate detail: %+v", res)
	}
}

func TestBDDGateZeroCountAndMissingHashUnverified(t *testing.T) {
	res := dispatchBDD(t, bddTaskBook,
		bddEnvJSON(t, map[string]any{"scenario_count": 0}))
	if res.Verdict != "unverified" {
		t.Fatalf("count=0 must unverified: %+v", res)
	}
	res = dispatchBDD(t, bddTaskBook,
		bddEnvJSON(t, map[string]any{"then_hash": nil}))
	if res.Verdict != "unverified" {
		t.Fatalf("missing then_hash must unverified: %+v", res)
	}
}

func TestBDDGateAuthorEqExecutorUnverified(t *testing.T) {
	res := dispatchBDD(t, bddTaskBook,
		bddEnvJSON(t, map[string]any{"executor": "bdd-author"}))
	if res.Verdict != "unverified" || !strings.Contains(res.Detail, "bdd gate") {
		t.Fatalf("author=executor must unverified: %+v", res)
	}
}

func TestBDDGateLegacyNoScenarioRefNotBlocked(t *testing.T) {
	// S9 legacy: 任务书无 scenario_ref, envelope 无 BDD 字段, done 不拦
	res := dispatchBDD(t, "do the thing",
		`{"task_id":"row-1","verdict":"done"}`)
	if res.Verdict != "done" {
		t.Fatalf("legacy done blocked: %+v", res)
	}
}

func TestBDDGateBlockedVerdictPassesThrough(t *testing.T) {
	res := dispatchBDD(t, bddTaskBook,
		bddEnvJSON(t, map[string]any{"verdict": "blocked",
			"trace_coverage": 0.0, "scenario_count": 0}))
	if res.Verdict != "blocked" {
		t.Fatalf("blocked must pass through: %+v", res)
	}
}

func TestBDDGateMissingAuthorOrExecutorUnverified(t *testing.T) {
	// envelope 与任务书都缺 author/executor 时不得 done (盲写三分离)
	book := "---\ntask_id: row-1\nscenario_ref: scenarios/row-1.scenarios.json\n---\ndo it\n"
	res := dispatchBDD(t, book,
		bddEnvJSON(t, map[string]any{"author": nil, "executor": nil}))
	if res.Verdict != "unverified" || !strings.Contains(res.Detail, "bdd gate") {
		t.Fatalf("missing author/executor must unverified: %+v", res)
	}
	res = dispatchBDD(t, book,
		bddEnvJSON(t, map[string]any{"executor": nil}))
	if res.Verdict != "unverified" {
		t.Fatalf("missing executor must unverified: %+v", res)
	}
	res = dispatchBDD(t, book,
		bddEnvJSON(t, map[string]any{"author": nil}))
	if res.Verdict != "unverified" {
		t.Fatalf("missing author must unverified: %+v", res)
	}
}
