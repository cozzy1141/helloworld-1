package credbroker

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// TestKeepAliveRevokesWhenRenewalStops proves the watcher does not simply exit
// when the coin flips: a refused renewal ends the lease immediately, on a
// detached context, instead of leaving the token alive until max_expires_at.
func TestKeepAliveRevokesWhenRenewalStops(t *testing.T) {
	var ends atomic.Int64
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/lease/renew", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_ = json.NewEncoder(w).Encode(map[string]string{"code": "renew-cap-reached"})
	})
	mux.HandleFunc("/v1/lease/end", func(w http.ResponseWriter, r *http.Request) {
		ends.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]int{"revoked": 0})
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	sess := &LeaseSession{
		Client: newLeaseClientForURL(srv.URL, nil),
		Token:  "cbt_test", TTL: time.Second,
		Cap: &Capability{ID: "cap-1", Lease: "lease-1", Lane: "lane-1",
			ExpiresAt: time.Now().Add(time.Minute)},
	}
	err := sess.KeepAlive(context.Background(), 10*time.Millisecond, nil)
	if err == nil {
		t.Fatal("a refused renewal must return an error")
	}
	if got := ends.Load(); got != 1 {
		t.Fatalf("lease end calls = %d, want 1", got)
	}
}
