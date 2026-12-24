package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/credbroker"
	"github.com/stickland1101/bridge/internal/pathrewrite"
	"github.com/stickland1101/bridge/internal/sched"
)

// seedExpiredQuarantineRaw writes an expired (instance, repo) quarantine with
// raw JSON so the fixture also covers the persisted attempts/evidence fields
// exactly as they land in colab-health.json.
func seedExpiredQuarantineRaw(t *testing.T, st *sched.ColabRuntimeState, dir string, attempts int, since, cooldown int64) {
	t.Helper()
	oldUntil := since + int64(sched.DefaultCheckoutQuarantineTTL/time.Second)
	raw, err := json.Marshal(map[string]any{
		"version": 1,
		"backends": map[string]any{
			"colab-a": map[string]any{
				"consecutive_failures": 2,
				"cooldown_until":       cooldown,
				"last_error":           "dial failed",
				"updated_at":           since,
				"checkout_quarantined": true,
				"checkout_path":        dir,
				"checkout_repo":        dir,
				"checkout_reason":      "旧证据 origin 不可达",
				"checkout_since":       since,
				"checkout_until":       oldUntil,
				"checkout_expires_at":  oldUntil,
				"checkout_checked_at":  since,
				"checkout_instance_id": "inst-1",
				"checkout_key_version": 2,
				"checkout_attempts":    attempts,
				"checkout_quarantines": []map[string]any{{
					"repo": dir, "reason": "旧证据 origin 不可达", "since": since,
					"instance_id": "inst-1", "expires_at": oldUntil, "attempts": attempts,
				}},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(st.HealthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	st.Reload()
}

func ttlRepairRunner(t *testing.T, root, workRoot, localRoot, dir string, st *sched.ColabRuntimeState) *acpRunner {
	t.Helper()
	r := checkoutGateRunner(t, filepath.Join(localRoot, "unused"), workRoot, st)
	r.cfg.rev = pathrewrite.New(map[string]string{localRoot: workRoot}, true)
	r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{
		FolderRepos: map[string]string{dir: "stickland1101/bridge.git"},
		Spec:        credbroker.DispatchSpec{Repo: "stickland1101/bridge.git"},
	}}
	r.noteSessionCwd(dir)
	return r
}

func cloneCallIndexes(fc *localExecWorkspaceClient) (cloneIdx, lastProbeIdx int) {
	cloneIdx, lastProbeIdx = -1, -1
	for i, call := range fc.calls {
		if strings.Contains(call, "wsync-clone") {
			cloneIdx = i
		}
		if call == checkoutProbeScript {
			lastProbeIdx = i
		}
	}
	return cloneIdx, lastProbeIdx
}

// 可修到期隔离：缺仓（目录不存在）TTL 到期后必须先走现成 clone repair、
// 再复探，成功清隔离放行。旧行为只读复探续期，此夹具到期自愈率=0。
func TestQuarantineTTLExpiredRepairsMissingCheckoutAndClears(t *testing.T) {
	root := t.TempDir()
	workRoot := filepath.Join(root, "work")
	upstream := filepath.Join(root, "upstream")
	localRoot := filepath.Join(root, "control")
	for _, d := range []string{workRoot, upstream, localRoot} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// C9 self-inject repo-exact env insteadOf overrides lease-global gitconfig;
	// translate injected prefix to local upstream instead.
	useCheckoutCloneFilePrefix(t, upstream)
	t.Setenv("BRIDGE_CRED_URL", "https://broker.smoke.test/v1/cred")
	seedBareRepo(t, upstream, "bridge")

	dir := filepath.Join(workRoot, "bridge") // 缺仓：目录不存在
	now := time.Now()
	since := now.Add(-2 * time.Hour).Unix()
	cooldown := now.Add(10 * time.Minute).Unix()
	st := checkoutGateState(t)
	seedExpiredQuarantineRaw(t, st, dir, 0, since, cooldown)

	fc := &localExecWorkspaceClient{t: t, env: []string{"HOME=" + root, "GIT_CONFIG_NOSYSTEM=1"}}
	r := ttlRepairRunner(t, root, workRoot, localRoot, dir, st)
	if err := r.ensureCheckoutReadyFor(context.Background(), fc, "colab-a", "inst-1", dir); err != nil {
		t.Fatalf("TTL 到期可修隔离应先 repair 再复探并放行，got %v", err)
	}
	cloneIdx, lastProbeIdx := cloneCallIndexes(fc)
	if cloneIdx < 0 {
		t.Fatalf("到期后应执行现成 clone repair，calls=%d 未见 clone 脚本", len(fc.calls))
	}
	if lastProbeIdx <= cloneIdx {
		t.Fatalf("repair 后应复探：cloneIdx=%d lastProbeIdx=%d", cloneIdx, lastProbeIdx)
	}
	if out, err := exec.Command("git", "-C", dir, "rev-parse", "--verify", "HEAD").Output(); err != nil || strings.TrimSpace(string(out)) == "" {
		t.Fatalf("repair 后 HEAD 应有效：%v %s", err, out)
	}
	st.Reload()
	h := st.Health["colab-a"]
	if h.CheckoutQuarantined || len(h.CheckoutQuarantines) != 0 {
		t.Fatalf("repair 成功应清隔离：%+v", h)
	}
	if h.CooldownUntil != cooldown || h.ConsecutiveFailures != 2 {
		t.Fatalf("清隔离不得触碰 cooldown：%+v", h)
	}
}

// 不可修到期隔离：非空非 git 目录 clone repair 必败。到期后仍须先 repair、
// 再复探；失败续隔离且证据更新（新 reason）、attempts 递增、退避后移
// （attempts 1→2 至少 30m），且紧接着的下一次放置被未到期隔离挡住、
// 不再重复 repair/probe（不无限只读/修复循环）。
func TestQuarantineTTLExpiredRepairFailureRenewsWithEvidenceAndBackoff(t *testing.T) {
	root := t.TempDir()
	workRoot := filepath.Join(root, "work")
	localRoot := filepath.Join(root, "control")
	dir := filepath.Join(workRoot, "bridge")
	for _, d := range []string{dir, localRoot} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	keep := filepath.Join(dir, "keep.txt")
	if err := os.WriteFile(keep, []byte("do not overwrite\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BRIDGE_CRED_URL", "https://broker.smoke.test/v1/cred")

	now := time.Now()
	since := now.Add(-2 * time.Hour).Unix()
	cooldown := now.Add(10 * time.Minute).Unix()
	st := checkoutGateState(t)
	seedExpiredQuarantineRaw(t, st, dir, 1, since, cooldown)

	fc := &localExecWorkspaceClient{t: t}
	r, logs := checkoutGateLogRunner(t, filepath.Join(localRoot, "unused"), workRoot, st)
	r.cfg.rev = pathrewrite.New(map[string]string{localRoot: workRoot}, true)
	r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{
		FolderRepos: map[string]string{dir: "stickland1101/bridge.git"},
		Spec:        credbroker.DispatchSpec{Repo: "stickland1101/bridge.git"},
	}}
	r.noteSessionCwd(dir)

	err := r.ensureCheckoutReadyFor(context.Background(), fc, "colab-a", "inst-1", dir)
	if !errors.Is(err, errCheckoutQuarantined) {
		t.Fatalf("repair 必败应续隔离，got %v", err)
	}
	cloneIdx, _ := cloneCallIndexes(fc)
	if cloneIdx < 0 {
		t.Fatalf("到期后应先尝试现成 clone repair 再续隔离，calls=%d 未见 clone 脚本", len(fc.calls))
	}
	if b, err := os.ReadFile(keep); err != nil || string(b) != "do not overwrite\n" {
		t.Fatalf("repair 不得覆盖非空非 git 目录：%q %v", b, err)
	}
	st.Reload()
	h := st.Health["colab-a"]
	if !h.CheckoutQuarantined || h.CheckoutPath != dir {
		t.Fatalf("失败应续隔离：%+v", h)
	}
	if h.CheckoutSince != since {
		t.Fatalf("续隔离应保留 since：got %d want %d", h.CheckoutSince, since)
	}
	if strings.Contains(h.CheckoutReason, "旧证据") || !strings.Contains(h.CheckoutReason, ".git") {
		t.Fatalf("续隔离应带新证据（缺 .git），got %q", h.CheckoutReason)
	}
	// attempts 1→2：退避至少 2×DefaultTTL，且 checked_at 更新为本次。
	if h.CheckoutUntil < now.Add(2*sched.DefaultCheckoutQuarantineTTL).Unix()-5 {
		t.Fatalf("退避应后移下次到期：until=%d want>=%d", h.CheckoutUntil, now.Add(2*sched.DefaultCheckoutQuarantineTTL).Unix()-5)
	}
	if h.CheckoutCheckedAt < now.Unix()-5 {
		t.Fatalf("续隔离应更新 checked_at：%+v", h)
	}
	if h.CooldownUntil != cooldown || h.ConsecutiveFailures != 2 || h.LastError != "dial failed" {
		t.Fatalf("续隔离不得触碰 cooldown/失败账本：%+v", h)
	}
	raw, err := os.ReadFile(st.HealthPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Backends map[string]struct {
			CheckoutAttempts    int `json:"checkout_attempts"`
			CheckoutQuarantines []struct {
				Attempts int    `json:"attempts"`
				Reason   string `json:"reason"`
			} `json:"checkout_quarantines"`
		} `json:"backends"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	b := doc.Backends["colab-a"]
	if b.CheckoutAttempts != 2 || len(b.CheckoutQuarantines) != 1 || b.CheckoutQuarantines[0].Attempts != 2 {
		t.Fatalf("attempts 应递增 1→2 并落盘：%s", raw)
	}
	if !strings.Contains(strings.Join(*logs, "\n"), "DISPATCH-CHECKOUT-REPROBE-RENEWED") {
		t.Fatalf("应记续隔离事件：%v", *logs)
	}

	// 不立即无限循环：退避期内再次放置直接被隔离挡住，不再 repair/probe。
	callsBefore := len(fc.calls)
	err = r.ensureCheckoutReadyFor(context.Background(), fc, "colab-a", "inst-1", dir)
	if !errors.Is(err, errCheckoutQuarantined) {
		t.Fatalf("退避期内应继续隔离，got %v", err)
	}
	if len(fc.calls) != callsBefore {
		t.Fatalf("退避期内不得重复 repair/probe：calls %d→%d", callsBefore, len(fc.calls))
	}
}
