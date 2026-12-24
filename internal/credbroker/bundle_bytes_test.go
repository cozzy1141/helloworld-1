package credbroker

import (
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

// TestBundleBytesCounted pins the bundle plane's byte accounting: a bundle
// upload is pack bytes crossing the broker, so it must land in the same
// traffic.git rows cred-traffic aggregates (stats.go counts only that event
// name), with repo/lane attribution — not only in the use.bundle Detail
// string. The use.bundle authorization row stays byte-free, so the upload
// is counted exactly once.
func TestBundleBytesCounted(t *testing.T) {
	// PASS_TO_PASS: with the plane off (the default) the route is not
	// mounted, answers 404, and writes no traffic row.
	t.Run("default off is unmounted", func(t *testing.T) {
		store, err := OpenStore("")
		if err != nil {
			t.Fatal(err)
		}
		auditFn := filepath.Join(t.TempDir(), "audit.jsonl")
		audit, err := OpenAuditLog(auditFn)
		if err != nil {
			t.Fatal(err)
		}
		srv := NewServer(store, audit, map[string]Entry{"git/test": {
			Name: "git/test", Upstream: "http://127.0.0.1:1", TokenEnv: "CREDBROKER_TEST_UNUSED",
		}})
		if srv.Bundle != nil {
			t.Fatal("bundle plane must stay nil until EnableBundlePush is called")
		}
		ts := httptest.NewServer(srv.DataHandler())
		defer ts.Close()
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/bundle/git%2Ftest/owner/demo.git", strings.NewReader("PACK"))
		req.Header.Set(bundleHeaderRef, "refs/heads/fix/off")
		req.Header.Set(bundleHeaderLane, "lane-off")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("disabled plane must 404, got %d", resp.StatusCode)
		}
		for _, ev := range readEvents(t, auditFn) {
			if ev.Event == "traffic.git" {
				t.Fatalf("disabled plane wrote a traffic row: %+v", ev)
			}
		}
	})

	// A successful bundle push leaves exactly one traffic.git row carrying
	// the uploaded bundle bytes and the response bytes, attributed to the
	// lane and repo. (The fixture clone also leaves relay traffic rows;
	// the bundle row is the one whose Detail names endpoint=bundle.)
	f := newBundleE2E(t, DefaultBundleMaxBytes, defaultBundleGrants())
	bundle := f.makeBundle(t, "fix/bytes", "one")
	status, body, _ := f.push(f.token, "refs/heads/fix/bytes", bundle, nil)
	if status != http.StatusOK {
		t.Fatalf("push must succeed, got %d: %s", status, body)
	}

	var traffic []Event
	for _, ev := range readEvents(t, f.auditFn) {
		switch {
		case ev.Event == "traffic.git" && strings.Contains(ev.Detail, "endpoint=bundle"):
			traffic = append(traffic, ev)
		case ev.Event == "use.bundle":
			if ev.BytesIn != 0 || ev.BytesOut != 0 {
				t.Fatalf("use.bundle authorization row must stay byte-free (no double count): %+v", ev)
			}
		}
	}
	if len(traffic) != 1 {
		t.Fatalf("want exactly one bundle traffic.git row, got %d", len(traffic))
	}
	ev := traffic[0]
	if ev.BytesIn != int64(len(bundle)) {
		t.Fatalf("BytesIn = %d, want uploaded bundle size %d", ev.BytesIn, len(bundle))
	}
	if ev.BytesOut != int64(len(body)) {
		t.Fatalf("BytesOut = %d, want response body size %d", ev.BytesOut, len(body))
	}
	if ev.Lane != "lane-bundle" || ev.Repo != "owner/demo.git" {
		t.Fatalf("attribution missing: lane=%q repo=%q", ev.Lane, ev.Repo)
	}
	if ev.Entry != "git/test" || ev.Op != OpPush || ev.Ref != "refs/heads/fix/bytes" {
		t.Fatalf("coordinates wrong: entry=%q op=%q ref=%q", ev.Entry, ev.Op, ev.Ref)
	}
	if ev.Decision != "allow" || ev.Result != "ok" {
		t.Fatalf("decision/result = %q/%q, want allow/ok", ev.Decision, ev.Result)
	}
}
