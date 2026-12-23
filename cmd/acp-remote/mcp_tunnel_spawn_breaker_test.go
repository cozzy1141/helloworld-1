package main

// UNICOM-MCP-FAILOVER regression tests (2026-12-24).
//
// Production shape: a resident backend with a known-bad codeg-mcp wrapper was
// selected, the MCP tunnel step failed (primary+fallback install exit=1) and
// the old adapterStep path ended in outcome=fatal error_code=mcp_tunnel_failed
// without a short breaker or a candidate switch. These tests lock the fix:
// mcp_tunnel_failed belongs to the single path-failure classification, opens
// the short spawn breaker (skipped by later selection, half-open after TTL),
// and backs off/retries instead of terminating on a single candidate.

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/preflight"
)

func TestMCPTunnelFailedIsPathFailoverClass(t *testing.T) {
	isolateOASpawnTest(t)
	if !deterministicSpawnBreakerCode("mcp_tunnel_failed") {
		t.Fatal("mcp_tunnel_failed must be classified as a path failure")
	}
	bad := stepTarget("mcp-bad")
	healthy := stepTarget("mcp-healthy")
	if _, err := markSpawnBreaker(bad, "mcp_tunnel_failed", errors.New("wrapper install exit=1")); err != nil {
		t.Fatalf("mark spawn breaker: %v", err)
	}
	kept, skipped := filterDeterministicSpawnBreakerTargets([]preflight.Target{bad, healthy}, time.Now())
	if len(kept) != 1 || kept[0].Backend.Name != "mcp-healthy" {
		t.Fatalf("bad-wrapper backend must be skipped, kept=%v", kept)
	}
	if len(skipped) != 1 || !containsAll(skipped[0], "backend=mcp-bad", "code=mcp_tunnel_failed") {
		t.Fatalf("skip reason must carry backend/code, got %v", skipped)
	}
	// Half-open: once the TTL expires the backend is selectable again.
	path := spawnBreakerPath()
	st := readSpawnBreakerLocked(path)
	e := st.Backends["mcp-bad"]
	e.UntilUnix = time.Now().Add(-time.Second).Unix()
	st.Backends["mcp-bad"] = e
	if err := writeSpawnBreakerLocked(path, st); err != nil {
		t.Fatal(err)
	}
	kept, skipped = filterDeterministicSpawnBreakerTargets([]preflight.Target{bad, healthy}, time.Now())
	if len(kept) != 2 || len(skipped) != 0 {
		t.Fatalf("expired breaker must be half-open/selectable, kept=%v skipped=%v", kept, skipped)
	}
}

func TestHandleMCPTunnelFailureSingleCandidateBacksOffNotFatal(t *testing.T) {
	isolateOASpawnTest(t)
	t.Setenv("BRIDGE_DISPATCH_RECHECK", "1ms")
	r, _ := credFailRunner(t, bytes.NewBuffer(nil))
	r.ctx = context.Background()
	target := stepTarget("mcp-single")
	err := errors.New("MCP tunnel wrapper unavailable: primary /usr/local/bin/codeg-mcp: exit=1; fallback /work/.bridge/bin/codeg-mcp: exit=1")
	targets, s := r.handleMCPTunnelFailure(target, err, []preflight.Target{target}, 0)
	if s.action == stepFatal || s.action == stepExit {
		t.Fatalf("MCP tunnel path failure must not terminate a single candidate, got %+v", s)
	}
	if s.action != stepRetry {
		t.Fatalf("single candidate should back off and retry, got %+v", s)
	}
	if len(targets) != 1 || targets[0].Backend.Name != "mcp-single" {
		t.Fatalf("unexpected target list after failover: %v", targets)
	}
	entry, open := spawnBreakerOpen("mcp-single", time.Now())
	if !open || entry.Code != "mcp_tunnel_failed" || entry.Failures < 1 {
		t.Fatalf("want open mcp_tunnel_failed breaker, got open=%v entry=%+v", open, entry)
	}
}

func containsAll(s string, subs ...string) bool {
	for _, sub := range subs {
		if !strings.Contains(s, sub) {
			return false
		}
	}
	return true
}
