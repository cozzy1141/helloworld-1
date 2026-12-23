// Command probe_artifact_http is the real-process smoke for the artifact
// fetch guard. It calls artifact.EnsureScript (the same interface used by
// acp-remote/bridge artifacts ensure), executes the generated script with a
// real /bin/sh + curl against a local HTTP server, and verifies:
//   - same-URL repeat ensure is blocked by shared permanent backoff (0 new bytes)
//   - backoff expiry revalidates with If-None-Match and accepts a 0-byte 304
//   - an ETag change allows exactly one new full pull
//   - two concurrent ensures for a valid sha share one download (lock+dedupe)
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/stickland1101/bridge/internal/artifact"
)

type assetServer struct {
	mu          sync.Mutex
	etag        string
	body        []byte
	requests    int
	conditional int
	fullBodies  int
	notModified int
	bytesSent   int64
}

func (s *assetServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests++
	cond := r.Header.Get("If-None-Match")
	if cond != "" {
		s.conditional++
	}
	if cond != "" && cond == s.etag {
		s.notModified++
		w.Header().Set("ETag", s.etag)
		w.WriteHeader(http.StatusNotModified)
		return
	}
	s.fullBodies++
	s.bytesSent += int64(len(s.body))
	w.Header().Set("ETag", s.etag)
	w.Header().Set("Content-Length", strconv.Itoa(len(s.body)))
	_, _ = w.Write(s.body)
}

func (s *assetServer) snapshot() (requests, conditional, full, notMod int, sent int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.requests, s.conditional, s.fullBodies, s.notModified, s.bytesSent
}

func runSHFail(script string) (string, error) {
	cmd := exec.Command("/bin/sh", "-c", script)
	raw, err := cmd.CombinedOutput()
	if err == nil {
		return string(raw), fmt.Errorf("script unexpectedly succeeded")
	}
	return string(raw), nil
}

func manifest(dir, url, sha string) *artifact.Manifest {
	return &artifact.Manifest{
		Version:  1,
		CacheDir: filepath.Join(dir, "cache"),
		Artifacts: []artifact.Spec{{
			Name: "adapter", URL: url, SHA256: sha,
			Dest: filepath.Join(dir, "bin", "adapter"), Kind: "file", Mode: "0755",
		}},
	}
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "probe_artifact_http: "+format+"\n", args...)
	os.Exit(1)
}

func main() {
	dir, err := os.MkdirTemp("", "eth-rx-ghpages-probe.")
	if err != nil {
		fail("mktemp: %v", err)
	}
	defer os.RemoveAll(dir)

	// --- Part 1: stale/wrong sha must not trigger repeat full pulls ---
	body := bytes.Repeat([]byte("0123456789abcdef"), 8192) // 128 KiB
	srv := &assetServer{etag: `"v1"`, body: body}
	ts := httptest.NewServer(srv)
	defer ts.Close()

	wrongSHA := strings.Repeat("0", 64)
	m := manifest(dir, ts.URL+"/asset", wrongSHA)
	script, err := artifact.EnsureScript(m, nil)
	if err != nil {
		fail("EnsureScript: %v", err)
	}
	if _, err := runSHFail(script); err != nil {
		fail("first ensure: %v", err)
	}
	req1, cond1, full1, nm1, sent1 := srv.snapshot()
	if full1 != 1 || sent1 != int64(len(body)) {
		fail("first ensure expected one full body: requests=%d conditional=%d full=%d notmod=%d bytes=%d",
			req1, cond1, full1, nm1, sent1)
	}

	out2, err := runSHFail(script)
	if err != nil {
		fail("second ensure: %v", err)
	}
	req2, cond2, full2, nm2, sent2 := srv.snapshot()
	if req2 != req1 || full2 != 1 || sent2 != sent1 {
		fail("second ensure must be blocked by backoff: requests %d->%d full %d->%d bytes %d->%d",
			req1, req2, full1, full2, sent1, sent2)
	}
	if !strings.Contains(out2, "artifact fetch backoff") || !strings.Contains(out2, "class=permanent") {
		fail("second ensure missing permanent backoff output: %s", out2)
	}

	// Expire the backoff timestamps (keep ETag metadata) -> conditional 304.
	httpMeta := filepath.Join(m.CacheDir, "http", wrongSHA)
	for _, suffix := range []string{".until", ".next"} {
		if err := os.Remove(httpMeta + suffix); err != nil && !os.IsNotExist(err) {
			fail("remove %s: %v", suffix, err)
		}
	}
	out3, err := runSHFail(script)
	if err != nil {
		fail("third ensure: %v", err)
	}
	req3, cond3, full3, nm3, sent3 := srv.snapshot()
	if req3 != req2+1 || cond3 != 1 || nm3 != 1 || full3 != 1 || sent3 != sent1 {
		fail("revalidation must be conditional 304 with zero body: requests=%d cond=%d full=%d notmod=%d bytes=%d",
			req3, cond3, full3, nm3, sent3)
	}
	if !strings.Contains(out3, "refusing full re-download") {
		fail("304 output missing refusal: %s", out3)
	}

	// ETag/body change -> exactly one new full pull, still rejected by sha.
	for _, suffix := range []string{".until", ".next"} {
		if err := os.Remove(httpMeta + suffix); err != nil && !os.IsNotExist(err) {
			fail("remove %s: %v", suffix, err)
		}
	}
	srv.mu.Lock()
	srv.etag = `"v2"`
	srv.body = bytes.Repeat([]byte("fedcba9876543210"), 8192)
	newLen := len(srv.body)
	srv.mu.Unlock()
	if _, err := runSHFail(script); err != nil {
		fail("fourth ensure: %v", err)
	}
	req4, _, full4, _, sent4 := srv.snapshot()
	if full4 != 2 || sent4 != int64(len(body)+newLen) {
		fail("ETag change must allow exactly one full pull: requests=%d full=%d bytes=%d",
			req4, full4, sent4)
	}

	// --- Part 2: concurrent valid ensure shares one download ---
	dir2, err := os.MkdirTemp("", "eth-rx-ghpages-probe-conc.")
	if err != nil {
		fail("mktemp conc: %v", err)
	}
	defer os.RemoveAll(dir2)
	validBody := bytes.Repeat([]byte("concurrent-body-"), 4096)
	sum := sha256.Sum256(validBody)
	validSHA := hex.EncodeToString(sum[:])
	srv2 := &assetServer{etag: `"c1"`, body: validBody}
	ts2 := httptest.NewServer(srv2)
	defer ts2.Close()
	m2 := manifest(dir2, ts2.URL+"/asset", validSHA)
	script2, err := artifact.EnsureScript(m2, nil)
	if err != nil {
		fail("EnsureScript conc: %v", err)
	}
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			errs[i] = exec.Command("/bin/sh", "-c", script2).Run()
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			fail("concurrent ensure[%d]: %v", i, err)
		}
	}
	creq, _, cfull, _, csent := srv2.snapshot()
	if creq != 1 || cfull != 1 || csent != int64(len(validBody)) {
		fail("concurrent ensure must share one full download: requests=%d full=%d bytes=%d",
			creq, cfull, csent)
	}

	res := map[string]any{
		"ok":                     true,
		"repeat_requests":        []int{req1, req2, req3, req4},
		"repeat_full_bodies":     []int{full1, full2, full3, full4},
		"repeat_conditional":     []int{cond1, cond2, cond3},
		"repeat_not_modified":    []int{nm1, nm2, nm3},
		"repeat_bytes_sent":      []int64{sent1, sent2, sent3, sent4},
		"concurrent_requests":    creq,
		"concurrent_full_bodies": cfull,
		"concurrent_bytes_sent":  csent,
	}
	enc := json.NewEncoder(os.Stdout)
	if err := enc.Encode(res); err != nil {
		fail("encode: %v", err)
	}
}
