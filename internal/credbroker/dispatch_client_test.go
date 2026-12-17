package credbroker

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// TestAdminClientRenewLeaseTooSoonBacksOffAndRetries covers the dispatch
// plane half of the 2026-12-15 renew-too-soon incident: AdminClient.renewLease
// used to flatten the broker's 429 into an opaque "admin status" string,
// dropping Retry-After / retry_after_s, so no caller could back off. It must
// now parse the hint, wait it out, retry, and succeed — revoking nothing.
func TestAdminClientRenewLeaseTooSoonBacksOffAndRetries(t *testing.T) {
	var attempts, revokes atomic.Int64
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/lease/derive", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"token": "cbt_child", "id": "cap-child",
			"expires_at":     time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
			"max_expires_at": time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339),
			"repo":           "stickland1101/bridge", "lane": "lane-1",
			"lease": "lease-1", "backend": "colab", "kind": "git", "derived_from": "cap-parent",
		})
	})
	mux.HandleFunc("/v1/lease/renew", func(w http.ResponseWriter, r *http.Request) {
		if attempts.Add(1) == 1 {
			w.Header().Set("Retry-After", "9")
			w.WriteHeader(http.StatusTooManyRequests)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": "renew-too-soon", "hint": "renewal arrived before the lease renew interval elapsed",
				"retry_after_s": 0.05,
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id": "cap-child", "expires_at": time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
			"renew_count": 1,
		})
	})
	mux.HandleFunc("/v1/capability/revoke", func(w http.ResponseWriter, r *http.Request) {
		revokes.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"revoked": 1})
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	c := newAdminClientForURL(srv.URL, nil)
	h, err := c.DeriveFromLease(context.Background(), "cbt_parent", DispatchSpec{
		Trace: "trace-1", Lane: "lane-1", Lease: "lease-1", Backend: "colab", Repo: "stickland1101/bridge.git",
	})
	if err != nil {
		t.Fatalf("DeriveFromLease: %v", err)
	}
	start := time.Now()
	got, err := h.Renew(time.Minute)
	if err != nil {
		t.Fatalf("Renew after too-soon backoff: %v", err)
	}
	if got.RenewCount != 1 || got.ID != "cap-child" {
		t.Fatalf("unexpected Renewed: %+v", got)
	}
	if n := attempts.Load(); n != 2 {
		t.Fatalf("renew attempts = %d, want 2 (too-soon + retry)", n)
	}
	if elapsed := time.Since(start); elapsed < 40*time.Millisecond {
		t.Fatalf("renew returned after %s; retry_after=0.05s hint was not waited out", elapsed)
	}
	if n := revokes.Load(); n != 0 {
		t.Fatalf("too-soon renewal must never revoke, got %d revocations", n)
	}
}

// TestAdminClientRenewLeaseTooSoonExhaustedReturnsTypedHint pins the bound:
// after maxLeaseRenewTooSoonRetries waits the typed refusal surfaces with
// its hint intact, so a heartbeat caller can schedule around it (and must
// not revoke on it). The body retry_after_s wins over the header.
func TestAdminClientRenewLeaseTooSoonExhaustedReturnsTypedHint(t *testing.T) {
	var attempts atomic.Int64
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/lease/renew", func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		w.Header().Set("Retry-After", "30")
		w.WriteHeader(http.StatusTooManyRequests)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": "renew-too-soon", "retry_after_s": 0.01,
		})
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	c := newAdminClientForURL(srv.URL, nil)
	_, err := c.renewLease(context.Background(), "cbt_child", "lease-1", "lane-1", time.Minute)
	if !IsRenewTooSoon(err) {
		t.Fatalf("exhausted too-soon must surface as IsRenewTooSoon, got %v", err)
	}
	if got := RenewTooSoonRetryAfter(err); got != 10*time.Millisecond {
		t.Fatalf("RetryAfter = %s, want 10ms (retry_after_s body wins over Retry-After header)", got)
	}
	if n := attempts.Load(); n != 1+maxLeaseRenewTooSoonRetries {
		t.Fatalf("renew attempts = %d, want %d (initial + bounded retries)", n, 1+maxLeaseRenewTooSoonRetries)
	}
}

// TestAdminClientRenewLeaseFatalSurfacesImmediately pins the other half:
// a genuine refusal (token-expired) is not retried, carries no retry hint,
// and is not IsRenewTooSoon — the caller keeps its fatal/revoke decision.
func TestAdminClientRenewLeaseFatalSurfacesImmediately(t *testing.T) {
	var attempts, revokes atomic.Int64
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/lease/renew", func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
		_ = json.NewEncoder(w).Encode(map[string]string{"code": "token-expired"})
	})
	mux.HandleFunc("/v1/capability/revoke", func(w http.ResponseWriter, r *http.Request) {
		revokes.Add(1)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	c := newAdminClientForURL(srv.URL, nil)
	_, err := c.renewLease(context.Background(), "cbt_child", "lease-1", "lane-1", time.Minute)
	if err == nil {
		t.Fatal("fatal refusal must return an error")
	}
	if IsRenewTooSoon(err) {
		t.Fatalf("token-expired must not classify as too-soon: %v", err)
	}
	var le *LeaseClientError
	if !errors.As(err, &le) || le.Code != CodeTokenExpired || le.Status != http.StatusUnauthorized {
		t.Fatalf("fatal refusal = %v, want typed token-expired/401", err)
	}
	if n := attempts.Load(); n != 1 {
		t.Fatalf("fatal refusal retried %d times, want exactly 1 attempt", n)
	}
	if n := revokes.Load(); n != 0 {
		t.Fatalf("renewLease itself must never revoke, got %d", n)
	}
}

// TestParseLeaseDenialRetryAfterSources covers both hint wirings the broker
// sends since the too-soon fix: the retry_after_s body field (precise,
// fractional) and the Retry-After header fallback (whole seconds).
func TestParseLeaseDenialRetryAfterSources(t *testing.T) {
	hdr := http.Header{}
	hdr.Set("Retry-After", "7")
	le := parseLeaseDenial(http.StatusTooManyRequests, hdr,
		[]byte(`{"code":"renew-too-soon","hint":"too soon"}`))
	if le.RetryAfter != 7*time.Second {
		t.Fatalf("header-only RetryAfter = %s, want 7s", le.RetryAfter)
	}
	le = parseLeaseDenial(http.StatusTooManyRequests, hdr,
		[]byte(`{"code":"renew-too-soon","retry_after":0.25}`))
	if le.RetryAfter != 250*time.Millisecond {
		t.Fatalf("retry_after alias RetryAfter = %s, want 250ms", le.RetryAfter)
	}
	if !strings.Contains(le.Error(), "retry_after=250ms") {
		t.Fatalf("error string must carry the hint for logs, got %q", le.Error())
	}
}

func TestAdminClientDeriveFromLeaseSendsRepoBinding(t *testing.T) {
	requests := make(chan leaseDeriveRequest, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/lease/derive", func(w http.ResponseWriter, r *http.Request) {
		var req leaseDeriveRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		requests <- req
		_ = json.NewEncoder(w).Encode(map[string]any{
			"token": "cbt_child_repo", "id": "cap-child-repo",
			"expires_at":     time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
			"max_expires_at": time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339),
			"repo":           req.Repo, "lane": "lane-b",
			"lease": "lease-1", "backend": "colab", "kind": "git", "derived_from": "cap-parent",
		})
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	c := newAdminClientForURL(srv.URL, nil)
	h, err := c.DeriveFromLease(context.Background(), "cbt_parent", DispatchSpec{
		Trace: "trace-1", Lane: "lane-b", Lease: "lease-1", Backend: "colab",
		Repo: "stickland1101/colab-lab.git",
	})
	if err != nil {
		t.Fatalf("DeriveFromLease: %v", err)
	}
	if got := <-requests; got.Repo != "stickland1101/colab-lab.git" || got.Lane != "lane-b" ||
		got.Lease != "lease-1" || got.Backend != "colab" || got.Kind != KindGit {
		t.Fatal("derive request lost admitted coordinates or declared repo and kind")
	}
	if h.Repo != "stickland1101/colab-lab.git" {
		t.Fatalf("handle repo = %q, want declared binding", h.Repo)
	}
}
