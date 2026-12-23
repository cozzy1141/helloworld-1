package main

// Fail-first acceptance fixture for SPAWN-CHECKOUT-FAILOVER-R2-DONE
// (2026-12-24).
//
// Shape reproduced from the 8502 incident: a repo/workdir whose checkout is
// absent on the candidate AND whose parent-lease token file is absent. The old
// path quarantines the checkout, opens the short spawn breaker, then burns the
// transient retry budget and settles as dispatch_queue_exhausted (a silent
// NOEXT at the lane layer). The fixed path must reject each candidate during
// precheck, never touch the retry budget/breaker, and name the missing
// repo/token/checkout/candidate explicitly.
//
// This fixture is intentionally written against the old public test helpers
// (no new symbols), so it compiles on the parent commit and fails there.

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/credbroker"
	"github.com/stickland1101/bridge/internal/preflight"
)

func TestAcceptanceSpawnPrecheckMissingCheckoutAndTokenSkipsWithoutBudgetBurn(t *testing.T) {
	isolateOASpawnTest(t)
	root := t.TempDir()
	// Local workdir is deliberately absent: the checkout cannot be repaired by
	// a workspace push. The folder map still resolves the repository, exactly
	// like the four-repo production folder map does.
	local := filepath.Join(root, "work-colab-lab-missing")
	remote := filepath.Join(root, "remote-colab-lab-missing")
	token := filepath.Join(root, "lease-colab-lab.token")
	adapter := filepath.Join(root, "bin", "unused-adapter.sh")
	manifest := filepath.Join(root, "artifacts.json")

	first := newFakeLease(t, "colab-x", root)
	resident := newFakeLease(t, "temp-mirror", root)

	r, _, tasksPath, inW, _ := newOARunner(t, "t-spawn-precheck", root, remote, adapter, manifest, false)
	defer inW.Close()
	r.cfg.localCwd = local
	r.credDispatch = &credDispatchIssuer{
		cfg: credDispatchConfig{
			Mode:            credDispatchModeLease,
			Spec:            credbroker.DispatchSpec{Repo: "stickland1101/colab-lab.git"},
			LeaseTokenFiles: map[string]string{"stickland1101/colab-lab.git": token},
			FolderRepos:     map[string]string{local: "stickland1101/colab-lab.git"},
		},
		logf: func(string, ...any) {},
	}
	r.f.waitMax = 200 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	code, fatal := waitRunTargets(t, r, []preflight.Target{first.target, resident.target}, ctx, 5*time.Second)
	if code == 0 {
		t.Fatalf("all candidates are unusable; want non-zero exit, got code=0")
	}
	if !strings.Contains(fatal, "spawn_candidate_unavailable") {
		t.Fatalf("terminal error must name the precheck failure, got fatal=%q", fatal)
	}

	decisions := readDecisionLogForBudgetTest(t, tasksPath)
	for _, want := range []string{
		"error_code=spawn_lease_token_missing",
		"backend=temp-mirror",
		"repo=stickland1101/colab-lab.git",
		"leasefile=" + token,
		"error_code=spawn_checkout_missing",
		"checkout=" + remote,
		"error_code=spawn_candidate_unavailable",
	} {
		if !strings.Contains(decisions, want) {
			t.Fatalf("decision log missing %q:\n%s", want, decisions)
		}
	}
	for _, bad := range []string{
		"dispatch_queue_exhausted",
		"transient_retry_budget_exhausted",
		"reason=checkout_backoff",
	} {
		if strings.Contains(decisions, bad) {
			t.Fatalf("precheck rejection must not burn the retry budget (%q):\n%s", bad, decisions)
		}
	}
	for _, backend := range []string{"colab-x", "temp-mirror"} {
		if _, open := spawnBreakerOpen(backend, time.Now()); open {
			t.Fatalf("precheck rejection must not open spawn breaker for %s", backend)
		}
	}
}
