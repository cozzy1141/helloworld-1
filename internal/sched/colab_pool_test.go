package sched

import (
	"strings"
	"testing"
	"time"
)

func poolLease(backend, id string, expiresIn time.Duration) ColabLease {
	l := activeLease(backend, id, expiresIn)
	l.Role = "pool"
	return l
}

func TestRotationViewExcludesPool(t *testing.T) {
	p := testPolicy()
	m, _ := newTestManager(t, p, testUsage(800, 400, 0, 0))
	// 现网文件的形状：backend="colab" + role=pool。兜底逻辑只能认 role 为空的
	// 旧记录，不能因为 status=active 就把它当成 active。
	m.Colab.Leases["colab"] = poolLease("colab", "lease-pool", 2*time.Hour)
	m.Colab.Leases["colab-p"] = poolLease("colab-p", "lease-pool2", 2*time.Hour)

	rot := m.Colab.RotationView(time.Now(), 3600)
	if rot.Active != nil {
		t.Fatalf("pool 租约不能被当成 active: %+v", rot.Active)
	}
	if rot.Warm != nil {
		t.Fatalf("pool 租约不能被当成 warm: %+v", rot.Warm)
	}

	// 有 warm 时仍然只认 active/warm，pool 不参与轮转。
	m.Colab.Leases["colab-b"] = rotationLease("colab-b", "lease-warm", "warm", "active", 3*time.Hour)
	rot = m.Colab.RotationView(time.Now(), 3600)
	if rot.Active != nil {
		t.Fatalf("只有 pool+warm 时 active 应为空: %+v", rot.Active)
	}
	if rot.Warm == nil || rot.Warm.ID != "lease-warm" {
		t.Fatalf("warm 仍应按 role 认出: %+v", rot.Warm)
	}
}

func TestRotationViewLegacyActiveBeatsPool(t *testing.T) {
	p := testPolicy()
	m, _ := newTestManager(t, p, testUsage(800, 400, 0, 0))
	m.Colab.Leases["colab"] = poolLease("colab", "lease-pool", 2*time.Hour)
	m.Colab.Leases["colab-a"] = activeLease("colab-a", "lease-legacy", 2*time.Hour)

	rot := m.Colab.RotationView(time.Now(), 3600)
	if rot.Active == nil || rot.Active.ID != "lease-legacy" {
		t.Fatalf("role 为空的旧记录才是 active: %+v", rot.Active)
	}
}

func TestPoolLeasesAndView(t *testing.T) {
	p := testPolicy()
	m, _ := newTestManager(t, p, testUsage(800, 400, 0, 0))
	m.Colab.Leases["colab-pb"] = poolLease("colab-pb", "pool-b", 2*time.Hour)
	m.Colab.Leases["colab-pa"] = poolLease("colab-pa", "pool-a", 2*time.Hour)
	// starting 的 pool 成员还不能接活，不进视图。
	m.Colab.Leases["colab-ps"] = rotationLease("colab-ps", "pool-starting", "pool", "starting", 2*time.Hour)
	// 非 pool 角色一律不算。
	m.Colab.Leases["colab-a"] = rotationLease("colab-a", "active-a", "active", "active", 2*time.Hour)
	m.Colab.Leases["colab-w"] = rotationLease("colab-w", "warm-w", "warm", "active", 2*time.Hour)

	got := m.Colab.PoolLeases()
	if len(got) != 2 || got[0].ID != "pool-a" || got[1].ID != "pool-b" {
		t.Fatalf("PoolLeases 应只返回 active 的 pool 成员并排序: %+v", got)
	}
	pv := m.Colab.PoolView()
	if len(pv.Members) != 2 {
		t.Fatalf("PoolView 成员数=%d", len(pv.Members))
	}
	if !pv.Ready(time.Now()) {
		t.Fatal("有健康 pool 成员时应 Ready")
	}

	// draining / degraded / 过期都不算就绪。
	m.Colab.Leases["colab-pa"] = func() ColabLease { l := poolLease("colab-pa", "pool-a", 2*time.Hour); l.Draining = true; return l }()
	m.Colab.Leases["colab-pb"] = func() ColabLease { l := poolLease("colab-pb", "pool-b", 2*time.Hour); l.Degraded = true; return l }()
	if pv := m.Colab.PoolView(); pv.Ready(time.Now()) {
		t.Fatal("draining/degraded 的 pool 成员不应 Ready")
	}
}

func TestColabAdmitsPoolLease(t *testing.T) {
	p := testPolicy()
	m, _ := newTestManager(t, p, testUsage(800, 400, 0, 0))
	m.Colab.Leases["colab-p"] = poolLease("colab-p", "lease-1", 2*time.Hour)

	c := colabCandidate("colab-p", 2*time.Hour)
	adm := m.ColabAdmission(c, time.Now())
	if !adm.Admitted {
		t.Fatalf("active 的 pool 租约应放行新会话: %+v", adm)
	}
	if !adm.ViaPool || adm.ViaWarm {
		t.Fatalf("应标记 ViaPool 且不是 ViaWarm: %+v", adm)
	}
	if adm.Lease.Role != "pool" || adm.Lease.ID != "lease-1" {
		t.Fatalf("准入应按 pool 租约算: %+v", adm.Lease)
	}
	if !strings.Contains(adm.Reason, "pool") {
		t.Fatalf("原因应带 pool 标记: %q", adm.Reason)
	}
	if adm.RemainingS < int64(time.Hour/time.Second) {
		t.Fatalf("remaining=%d", adm.RemainingS)
	}
}

func TestColabAdmitsPoolLeaseByRuntimeID(t *testing.T) {
	p := testPolicy()
	m, _ := newTestManager(t, p, testUsage(800, 400, 0, 0))
	// 后端名与租约 backend 不一致时，按执行端自报的 runtime id 命中 pool。
	m.Colab.Leases["colab-p"] = poolLease("colab-p", "lease-1", 2*time.Hour)

	c := colabCandidate("colab", 2*time.Hour) // RuntimeID = lease-1
	adm := m.ColabAdmission(c, time.Now())
	if !adm.Admitted || !adm.ViaPool {
		t.Fatalf("按 runtime id 命中 pool 租约也应放行: %+v", adm)
	}
}

func TestColabPoolDrainingRejectsNewSessionsButKeepsAffinity(t *testing.T) {
	p := testPolicy()
	m, _ := newTestManager(t, p, testUsage(800, 400, 0, 0))
	draining := poolLease("colab-p", "lease-1", 2*time.Hour)
	draining.Draining = true
	m.Colab.Leases["colab-p"] = draining
	// 即使 warm 就绪，draining 的 pool 成员也只停新会话，不改走 warm。
	m.Colab.Leases["colab-b"] = rotationLease("colab-b", "lease-warm", "warm", "active", 3*time.Hour)

	c := colabCandidate("colab-p", 2*time.Hour)
	adm := m.ColabAdmission(c, time.Now())
	if adm.Admitted || adm.Fatal || adm.ViaWarm {
		t.Fatalf("draining 的 pool 成员应拒绝新会话（非 fatal，不改走 warm）: %+v", adm)
	}
	if !strings.Contains(adm.Reason, "draining") {
		t.Fatalf("原因应说明 draining: %q", adm.Reason)
	}
	// 已有会话的接续不受影响：fitForAffinity 只看 Fatal。
	if !m.fitForAffinity(c, 300, true, time.Now()) {
		t.Fatal("draining 的 pool 成员不应挡住已有会话的接续")
	}
}

func TestColabPoolSameGatesAsActive(t *testing.T) {
	now := time.Now()
	t.Run("degraded", func(t *testing.T) {
		p := testPolicy()
		m, _ := newTestManager(t, p, testUsage(800, 400, 0, 0))
		l := poolLease("colab-p", "lease-1", 2*time.Hour)
		l.Degraded = true
		m.Colab.Leases["colab-p"] = l

		adm := m.ColabAdmission(colabCandidate("colab-p", 2*time.Hour), now)
		if adm.Admitted || adm.Fatal || !strings.Contains(adm.Reason, "degraded") {
			t.Fatalf("degraded 的 pool 成员应拒绝新会话但不 fatal: %+v", adm)
		}
	})
	t.Run("expired", func(t *testing.T) {
		p := testPolicy()
		m, _ := newTestManager(t, p, testUsage(800, 400, 0, 0))
		l := poolLease("colab-p", "lease-1", -time.Hour)
		m.Colab.Leases["colab-p"] = l

		adm := m.ColabAdmission(colabCandidate("colab-p", -time.Hour), now)
		if adm.Admitted || !adm.Fatal || !strings.Contains(adm.Reason, "expired") {
			t.Fatalf("过期的 pool 成员应 fatal: %+v", adm)
		}
	})
	t.Run("draining but expired", func(t *testing.T) {
		p := testPolicy()
		m, _ := newTestManager(t, p, testUsage(800, 400, 0, 0))
		l := poolLease("colab-p", "lease-1", -time.Hour)
		l.Draining = true
		m.Colab.Leases["colab-p"] = l

		c := colabCandidate("colab-p", -time.Hour)
		adm := m.ColabAdmission(c, now)
		if adm.Admitted || !adm.Fatal || !strings.Contains(adm.Reason, "expired") {
			t.Fatalf("过期的 pool 成员即使 draining 也应 fatal: %+v", adm)
		}
		if m.fitForAffinity(c, 300, true, now) {
			t.Fatal("过期的 pool 成员不应接续")
		}
	})
	t.Run("reserved slot", func(t *testing.T) {
		p := testPolicy()
		m, _ := newTestManager(t, p, testUsage(800, 400, 0, 0))
		m.Colab.Leases["colab-p"] = poolLease("colab-p", "lease-1", 2*time.Hour)

		c := colabCandidate("colab-p", 2*time.Hour)
		c.Sessions = 1 // 2 个槽位，保留 1 个
		adm := m.ColabAdmission(c, now)
		if adm.Admitted || !strings.Contains(adm.Reason, "reserve") {
			t.Fatalf("pool 成员同样受会话保留槽位约束: %+v", adm)
		}
	})
}
