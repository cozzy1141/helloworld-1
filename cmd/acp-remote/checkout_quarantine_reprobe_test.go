package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/sched"
)

func seedCheckoutGateHealth(t *testing.T, st *sched.ColabRuntimeState, backend string, h sched.ColabHealth) {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"version":  1,
		"backends": map[string]sched.ColabHealth{backend: h},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(st.HealthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	st.Reload()
}

func checkoutGateLogRunner(t *testing.T, local, remote string, st *sched.ColabRuntimeState) (*acpRunner, *[]string) {
	t.Helper()
	var logs []string
	r := checkoutGateRunner(t, local, remote, st)
	r.logf = func(format string, args ...any) {
		line := fmt.Sprintf(format, args...)
		logs = append(logs, line)
		t.Log(line)
	}
	return r, &logs
}

// TTL 到期 + origin 已恢复：复探就绪直接清隔离（无需 repair）并记事件；cooldown 原样保留。
func TestCheckoutGateExpiredReprobeClearsWhenOriginRecovered(t *testing.T) {
	local := writeWorkspace(t, map[string]string{"go.mod": "module x\n"})
	remote := "/work/bridge"
	st := checkoutGateState(t)
	now := time.Now()
	since := now.Add(-time.Hour)
	cooldown := now.Add(10 * time.Minute).Unix()
	seedCheckoutGateHealth(t, st, "colab-a", sched.ColabHealth{
		CheckoutQuarantined: true, CheckoutPath: remote, CheckoutReason: "origin 不可达",
		CheckoutSince: since.Unix(), CheckoutUntil: since.Add(sched.DefaultCheckoutQuarantineTTL).Unix(),
		CheckoutCheckedAt: since.Unix(), UpdatedAt: since.Unix(),
		ConsecutiveFailures: 2, CooldownUntil: cooldown, LastError: "dial failed",
	})
	fc := &checkoutGateClient{
		probeOut:  "exists=1\ngitdir=1\nhead=1\norigin=https://example.test/bridge.git\n",
		reachable: true,
	}
	r, logs := checkoutGateLogRunner(t, local, remote, st)
	if err := r.ensureCheckoutReady(context.Background(), fc, "colab-a", remote); err != nil {
		t.Fatalf("TTL 到期且 origin 可达应解除隔离：%v", err)
	}
	if fc.pushed != 0 {
		t.Fatalf("复探已就绪不应 repair/重推，pushed=%d", fc.pushed)
	}
	st.Reload()
	h := st.Health["colab-a"]
	if h.CheckoutQuarantined || h.CheckoutPath != "" || h.CheckoutUntil != 0 {
		t.Fatalf("复探就绪应清 quarantine：%+v", h)
	}
	if h.CooldownUntil != cooldown || h.ConsecutiveFailures != 2 {
		t.Fatalf("清隔离不得触碰 cooldown：%+v", h)
	}
	if !strings.Contains(strings.Join(*logs, "\n"), "DISPATCH-CHECKOUT-REPROBE-CLEARED") {
		t.Fatalf("应记复探解除事件：%v", *logs)
	}
}

// TTL 到期 + origin 仍不可达：先 repair（本夹具无 clone 绑定，走重推）再
// 复探；仍失败带新证据续隔离（reason 更新、attempts=1、退避 15m、since
// 保留），不清 cooldown，并继续以 errCheckoutQuarantined 拒绝绑定。
func TestCheckoutGateExpiredReprobeRenewsWhenOriginStillUnreachable(t *testing.T) {
	local := writeWorkspace(t, map[string]string{"go.mod": "module x\n"})
	remote := "/work/newapi"
	st := checkoutGateState(t)
	now := time.Now()
	since := now.Add(-2 * time.Hour)
	oldUntil := since.Add(sched.DefaultCheckoutQuarantineTTL).Unix()
	cooldown := now.Add(10 * time.Minute).Unix()
	seedCheckoutGateHealth(t, st, "colab-a", sched.ColabHealth{
		CheckoutQuarantined: true, CheckoutPath: remote, CheckoutReason: "origin 不可达",
		CheckoutSince: since.Unix(), CheckoutUntil: oldUntil, CheckoutCheckedAt: since.Unix(),
		UpdatedAt: since.Unix(), ConsecutiveFailures: 2, CooldownUntil: cooldown,
		LastError: "dial failed",
	})
	fc := &checkoutGateClient{
		probeOut: "exists=1\ngitdir=1\nhead=1\norigin=https://example.test/newapi.git\n",
		originOut: "probe_rc=128\nrefs=0\n" +
			"effective=https://example.test/v1/cred/v1/git/git/github/stickland1101/newapi.git\n" +
			"err=fatal: unable to access 'https://example.test/x': The requested URL returned error: 404\n",
	}
	r, logs := checkoutGateLogRunner(t, local, remote, st)
	err := r.ensureCheckoutReady(context.Background(), fc, "colab-a", remote)
	if !errors.Is(err, errCheckoutQuarantined) {
		t.Fatalf("origin 仍不可达应继续隔离，got %v", err)
	}
	if fc.pushed != 1 {
		t.Fatalf("到期未就绪应先 repair 一次再复探，pushed=%d", fc.pushed)
	}
	st.Reload()
	h := st.Health["colab-a"]
	if !h.CheckoutQuarantined || h.CheckoutPath != remote ||
		!strings.Contains(h.CheckoutReason, "origin 不可达") || !strings.Contains(h.CheckoutReason, "404") {
		t.Fatalf("续期应保留隔离并写入新证据 reason：%+v", h)
	}
	if h.CheckoutAttempts != 1 {
		t.Fatalf("续期 attempts 应递增到 1：%+v", h)
	}
	if h.CheckoutSince != since.Unix() {
		t.Fatalf("续期应保留 since：got %d want %d", h.CheckoutSince, since.Unix())
	}
	if h.CheckoutUntil <= oldUntil || h.CheckoutUntil < now.Add(sched.DefaultCheckoutQuarantineTTL).Unix()-2 ||
		h.CheckoutUntil > now.Add(sched.DefaultCheckoutQuarantineTTL).Unix()+5 {
		t.Fatalf("续期应按 attempts=1 退避滚动 TTL（15m）：old=%d new=%d", oldUntil, h.CheckoutUntil)
	}
	if h.CheckoutCheckedAt < now.Unix()-2 {
		t.Fatalf("续期应记录复探时间：%+v", h)
	}
	if h.CooldownUntil != cooldown || h.ConsecutiveFailures != 2 || h.LastError != "dial failed" {
		t.Fatalf("续期不得触碰 cooldown/失败账本：%+v", h)
	}
	if !strings.Contains(strings.Join(*logs, "\n"), "DISPATCH-CHECKOUT-REPROBE-RENEWED") {
		t.Fatalf("应记复探续期事件：%v", *logs)
	}
	joined := strings.Join(*logs, "\n")
	if !strings.Contains(joined, "HTTP 404") || !strings.Contains(joined, "returned error: 404") {
		t.Fatalf("到期 repair 后复探日志应保留新探测的分型与失败原文：%s", joined)
	}
}
