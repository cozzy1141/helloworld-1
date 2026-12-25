package main

// pi v1.10 attempts=0 冷却吃满预算回归边界夹具（2026-12-25）。
// 既有 migcool0019/pi110 覆盖单候选现场值；本组补三边界：
//  1. 双冷却候选按最早解冻选，不等最晚；
//  2. attempts 已记 1 后 futile 冷却仍 fail-fast，不吃剩余预算；
//  3. 解冻点恰在 deadline-minCooldownMargin 前 1s 仍等并选中。

import (
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/sched"
)

func TestPiV110EarliestThawWins(t *testing.T) {
	c := newVClock()
	r, _ := vclockRunner(t, c, map[string]time.Duration{
		"colab-early": 2 * time.Minute,
		"colab-late":  9 * time.Minute,
	})
	early := migrateTargetFixture("colab-early", sched.ColabLease{Status: "active"}, "http://127.0.0.1:1")
	late := migrateTargetFixture("colab-late", sched.ColabLease{Status: "active"}, "http://127.0.0.1:2")
	r.admitFn = func(preflight.Options) []preflight.Target { return []preflight.Target{late, early} }
	cfg := migrationConfig{total: 10 * time.Minute, maxLeases: 3, leaseRetries: 3, recheck: 15 * time.Second}
	start := c.now()
	ledger := newMigrationLedger(start, cfg)
	got, ok, why := r.migrationTargetLedger(start.Add(cfg.total), &migrationTried{}, cfg.recheck, ledger)
	if !ok || got.Backend.Name != "colab-early" {
		t.Fatalf("应按最早解冻选中 colab-early，ok=%v got=%+v why=%s ledger=%s", ok, got, why, ledger.text())
	}
	if c.waited() > 2*time.Minute+time.Second {
		t.Fatalf("等待 %s 超过最早冷却 2m（等了最晚候选）", c.waited())
	}
}

func TestPiV110FutileCooldownAfterAttemptFailsFast(t *testing.T) {
	c := newVClock()
	r, _ := vclockRunner(t, c, map[string]time.Duration{"colab-h": 9*time.Minute + 59*time.Second})
	r.admitFn = fixtureAdmit(migrateTargetFixture("colab-h", sched.ColabLease{Status: "active"}, "http://127.0.0.1:1"))
	cfg := migrationConfig{total: 10 * time.Minute, maxLeases: 3, leaseRetries: 3, recheck: 15 * time.Second}
	start := c.now()
	ledger := newMigrationLedger(start, cfg)
	ledger.bumpLease() // attempts=1 已发生
	_, ok, why := r.migrationTargetLedger(start.Add(cfg.total), &migrationTried{}, cfg.recheck, ledger)
	if ok {
		t.Fatal("futile 冷却不该选出目标")
	}
	if c.waited() > maxMigrationCooldownWait {
		t.Fatalf("attempts>=1 后 futile 冷却仍吃预算：waited=%s why=%q ledger=%s", c.waited(), why, ledger.text())
	}
	if ledger.attempts != 1 {
		t.Fatalf("attempts 应保持 1，ledger=%s", ledger.text())
	}
}

func TestPiV110ThawOneSecondInsideMarginWaits(t *testing.T) {
	c := newVClock()
	cool := 10*time.Minute - minCooldownMargin - time.Second
	r, _ := vclockRunner(t, c, map[string]time.Duration{"colab-h": cool})
	r.admitFn = fixtureAdmit(migrateTargetFixture("colab-h", sched.ColabLease{Status: "active"}, "http://127.0.0.1:1"))
	cfg := migrationConfig{total: 10 * time.Minute, maxLeases: 3, leaseRetries: 3, recheck: 15 * time.Second}
	start := c.now()
	ledger := newMigrationLedger(start, cfg)
	got, ok, why := r.migrationTargetLedger(start.Add(cfg.total), &migrationTried{}, cfg.recheck, ledger)
	if !ok || got.Backend.Name != "colab-h" {
		t.Fatalf("解冻点在 margin 内 1s 应等并选中，ok=%v why=%s ledger=%s", ok, why, ledger.text())
	}
}
