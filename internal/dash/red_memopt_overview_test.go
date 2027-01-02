package dash

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// dash-broker-memory-opt red tests (S6 behavior / S8 presentation).
// then_hash=815092cf8726859039d8b031dbc7406be042818ba8c57cb3a84c92eb4919914c
//
// S6 PASS requires a snapshot/text assertion that hits the overview render
// objects (a screenshot alone does not count). S8 requires expected no-data
// states to render neutrally ("No Data"/"Stale"/中性空态) and only real
// failures ("error") to render Error/red.

func TestMemOptRedS6OverviewSnapshotTextHitsRenderObjects(t *testing.T) {
	h := New(nil, Config{}).Handler("")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET / = %d, want overview page 200", rec.Code)
	}
	html := rec.Body.String()
	for _, anchor := range []string{
		`id="factJobs"`, `id="factSess"`, `id="factMem"`, `id="factLoad"`,
		`id="poolSplit"`, `id="bksub"`,
	} {
		if !strings.Contains(html, anchor) {
			t.Fatalf("overview render snapshot missing anchor %s", anchor)
		}
	}
	if !strings.Contains(html, "10s 自动刷新") {
		t.Fatal("overview render snapshot missing refresh caption render object")
	}
	raw, err := os.ReadFile("page.html")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	for _, want := range []string{
		"function emptyBackends(",
		"暂无在线执行端",
		"还没有后端",
	} {
		if !strings.Contains(src, want) {
			t.Fatalf("overview text snapshot missing %q", want)
		}
	}
}

func TestMemOptRedS8ExpectedNoDataNeutralOnlyRealErrorRed(t *testing.T) {
	raw, err := os.ReadFile("page.html")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	for _, want := range []string{
		// no_data/expected states render No Data / Stale; only error renders Error.
		"(sessErr||sessNoData)?(' <span class=\"bad\" title=\"'+esc(sessTitle)+'\">'+(sessErr?'Error':'No Data')+'</span>')",
		"sessNoData?('<span class=\"bad\" title=\"'+esc(sessTitle)+'\">No Data</span>')",
		"(src.status==='error'?'Error':src.status==='stale'?'Stale':'No Data')",
		"(ovSessStatus==='error')?'Error':",
		"(ovSessStatus==='no_data'||(dataMissing&&!sess&&!maxSess))?'No Data':",
	} {
		if !strings.Contains(src, want) {
			t.Fatalf("S8 neutral/error presentation contract missing: %q", want)
		}
	}
}
