//go:build packinvariant

// Package credbroker pack-invariant acceptance.
//
// Contract (PLAN §0): the broker only mints, authorizes and enforces
// ref_allow. A packfile must never cross it: fetch is direct to the upstream,
// and a push through the broker is a ref update, not a pack relay.
//
// This file is deliberately behind the `packinvariant` build tag: on the
// current tree the invariant does NOT hold yet (the relay still forwards
// upload-pack responses and receive-pack packs), so it cannot join the default
// `go test ./...` gate without going red. The acceptance runner
// (scripts/acceptance/broker-packfile-invariant-20261223/run.sh) runs it in
// self-test mode, where the current-shape FAIL is the expected result, and in
// strict mode for the cred change that makes the invariant true.
package credbroker

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
)

// packRecorder sits between the broker and the git-http-backend upstream and
// measures exactly the bytes the broker forwards: upload-pack response bodies
// and the pack section of receive-pack request bodies.
type packRecorder struct {
	t        *testing.T
	upstream *url.URL
	srv      *httptest.Server
	client   *http.Client

	mu            sync.Mutex
	uploadReqs    int
	uploadBytes   int64
	receiveReqs   int
	receivePack   int64
	receiveBodies int64
}

func newPackRecorder(t *testing.T, upstream string) *packRecorder {
	t.Helper()
	u, err := url.Parse(upstream)
	if err != nil {
		t.Fatalf("parse upstream %q: %v", upstream, err)
	}
	r := &packRecorder{
		t:        t,
		upstream: u,
		client: &http.Client{Transport: &http.Transport{
			// Same anti-SSRF rule as the broker: never inherit env proxies.
			Proxy: nil,
		}},
	}
	r.srv = httptest.NewServer(http.HandlerFunc(r.serve))
	t.Cleanup(r.srv.Close)
	return r
}

func (r *packRecorder) URL() string { return r.srv.URL }

func (r *packRecorder) serve(w http.ResponseWriter, req *http.Request) {
	body, err := io.ReadAll(io.LimitReader(req.Body, maxPushBody+1))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	_ = req.Body.Close()

	isUpload := req.Method == http.MethodPost && strings.HasSuffix(req.URL.Path, "/git-upload-pack")
	isReceive := req.Method == http.MethodPost && strings.HasSuffix(req.URL.Path, "/git-receive-pack")
	if isReceive {
		_, packOff, d := parsePushCommands(body)
		r.mu.Lock()
		r.receiveReqs++
		r.receiveBodies += int64(len(body))
		if d == nil {
			r.receivePack += int64(len(body) - packOff)
		}
		r.mu.Unlock()
	}

	target := *r.upstream
	target.Path = strings.TrimRight(target.Path, "/") + req.URL.Path
	target.RawQuery = req.URL.RawQuery
	out, err := http.NewRequestWithContext(req.Context(), req.Method, target.String(), bytes.NewReader(body))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	for k, vv := range req.Header {
		if k == "Host" || k == "Content-Length" {
			continue
		}
		for _, v := range vv {
			out.Header.Add(k, v)
		}
	}
	resp, err := r.client.Do(out)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	for k, vv := range resp.Header {
		for _, v := range vv {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	if isUpload {
		n, _ := io.Copy(w, resp.Body)
		r.mu.Lock()
		r.uploadReqs++
		r.uploadBytes += n
		r.mu.Unlock()
		return
	}
	_, _ = io.Copy(w, resp.Body)
}

func (r *packRecorder) snapshot() (uploadReqs int, uploadBytes, receiveReqs, receivePack int64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.uploadReqs, r.uploadBytes, int64(r.receiveReqs), r.receivePack
}

// attachRecorder points the fixture entry at the recording upstream. The entry
// keeps its credential env: only the hop target changes.
func attachRecorder(t *testing.T, e *e2e) *packRecorder {
	t.Helper()
	rec := newPackRecorder(t, e.upstrm.URL)
	ent := e.server.Git.entries["git/test"]
	ent.Upstream = rec.URL()
	e.server.Git.entries["git/test"] = ent
	return rec
}

// TestPackfileInvariant is the fail-first contract. Subtest 1 and 2 are
// PASS_TO_PASS on the current tree; subtest 3 is FAIL_TO_PASS and must stay red
// until the cred change removes pack forwarding from the broker.
func TestPackfileInvariant(t *testing.T) {
	t.Run("DirectFetchRC0", func(t *testing.T) {
		e := newE2E(t, defaultE2EGrants())
		dir := t.TempDir()
		// Fetch straight from the upstream host, the shape a lane uses after
		// exchanging its capability for a repo-scoped installation token.
		e.mustRun("", append([]string{"clone", "-q"}, e.upstrm.URL+"/owner/demo.git", dir)...)
		if got := strings.TrimSpace(mustStdout(t, dir, e, "rev-parse", "HEAD")); got != e.bareRev("refs/heads/main") {
			t.Fatalf("direct clone HEAD = %s, want %s", got, e.bareRev("refs/heads/main"))
		}
		for _, ev := range e.events() {
			if ev.Event == "traffic.git" {
				t.Fatalf("direct fetch reached the broker: %+v", ev)
			}
		}
	})

	t.Run("PushViaBrokerRefUpdate", func(t *testing.T) {
		e := newE2E(t, defaultE2EGrants())
		work := e.clone("pushinv")
		e.mustRun(work, "checkout", "-q", "-b", "fix/invariant")
		e.commit(work, "INV.md", "invariant\n", "invariant push")
		head := strings.TrimSpace(mustStdout(t, work, e, "rev-parse", "HEAD"))
		if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "HEAD:refs/heads/fix/invariant")...); err != nil {
			t.Fatalf("push through broker failed: %v\n%s", err, out)
		}
		if got := e.bareRev("refs/heads/fix/invariant"); got != head {
			t.Fatalf("upstream ref = %q, want pushed head %s", got, head)
		}
	})

	t.Run("BrokerForwardedPackBytesZero", func(t *testing.T) {
		e := newE2E(t, defaultE2EGrants())
		rec := attachRecorder(t, e)

		// Fetch through the broker: upload-pack must not answer with a pack.
		work := e.clone("invfetch")
		e.fetch(work)
		// Push new objects through the broker: only the ref command may cross.
		e.mustRun(work, "checkout", "-q", "-b", "fix/invpack")
		e.commit(work, "INV2.md", "pack\n", "invariant pack")
		if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "HEAD:refs/heads/fix/invpack")...); err != nil {
			t.Fatalf("push through broker failed: %v\n%s", err, out)
		}

		uploadReqs, uploadBytes, receiveReqs, receivePack := rec.snapshot()
		if uploadReqs > 0 || uploadBytes > 0 {
			t.Errorf("broker forwarded upload-pack pack data: requests=%d response_bytes=%d, want 0/0", uploadReqs, uploadBytes)
		}
		if receiveReqs > 0 || receivePack > 0 {
			t.Errorf("broker forwarded receive-pack pack data: requests=%d pack_bytes=%d, want 0/0", receiveReqs, receivePack)
		}
	})
}
