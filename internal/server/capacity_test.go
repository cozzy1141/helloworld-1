package server

import (
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func capacityServer(cfg Config, probe func() capacityInputs) *Server {
	s := New(cfg)
	s.cfg.SessionCapacityRefresh = time.Nanosecond
	s.capProbe = probe
	return s
}

func TestCapacityFixedWhenDynamicDisabled(t *testing.T) {
	s := New(Config{MaxJobs: 4, MaxSessions: 6})
	sc := s.capacity()
	if sc.Dynamic || sc.Limit != 6 || sc.Cap != 6 {
		t.Fatalf("未启用动态容量时应保持固定上限: %+v", sc)
	}
}

func TestCapacityFromHostHeadroom(t *testing.T) {
	s := capacityServer(Config{
		MaxJobs: 4, MaxSessions: 12,
		SessionMemMB: 300, SessionMemSafety: 1, SessionMemReserveMB: 512,
	}, func() capacityInputs {
		return capacityInputs{HostAvailMB: 3000, CgroupHeadroomMB: -1}
	})
	atomic.StoreInt64(&s.sessions, 2)
	sc := s.capacity()
	// 3000-512=2488，2488/300=8，已有 2 个 -> 10。
	if !sc.Dynamic || sc.Limit != 10 || sc.BudgetMB != 2488 || sc.PerSessionMB != 300 {
		t.Fatalf("宿主余量折算不对: %+v", sc)
	}
}

func TestCapacityRespectsCgroupHeadroom(t *testing.T) {
	s := capacityServer(Config{
		MaxJobs: 4, MaxSessions: 12,
		SessionMemMB: 300, SessionMemSafety: 1, SessionMemReserveMB: 512,
	}, func() capacityInputs {
		return capacityInputs{HostAvailMB: 4000, CgroupHeadroomMB: 600}
	})
	atomic.StoreInt64(&s.sessions, 2)
	sc := s.capacity()
	// 宿主预算 3488，但 cgroup 只剩 600；600/300=2，已有 2 个 -> 4。
	if sc.Limit != 4 || sc.BudgetMB != 600 || sc.HeadroomMB != 600 {
		t.Fatalf("cgroup 余量应压过宿主余量: %+v", sc)
	}
}

func TestCapacityNeverBelowRunning(t *testing.T) {
	s := capacityServer(Config{
		MaxJobs: 4, MaxSessions: 12,
		SessionMemMB: 300, SessionMemSafety: 1, SessionMemReserveMB: 512,
	}, func() capacityInputs {
		return capacityInputs{HostAvailMB: 100, CgroupHeadroomMB: -1}
	})
	atomic.StoreInt64(&s.sessions, 5)
	sc := s.capacity()
	if sc.Limit != 5 {
		t.Fatalf("内存紧张时不能把上限压到在用会话数以下: %+v", sc)
	}
}

func TestCapacityUnknownMemoryFallsBackToCap(t *testing.T) {
	s := capacityServer(Config{
		MaxJobs: 4, MaxSessions: 12,
		SessionMemMB: 300, SessionMemSafety: 1,
	}, func() capacityInputs {
		return capacityInputs{HostAvailMB: 0, CgroupHeadroomMB: -1}
	})
	sc := s.capacity()
	if sc.Limit != 12 || sc.BudgetMB != -1 {
		t.Fatalf("读不到内存时应退回配置硬顶: %+v", sc)
	}
}

func TestSessionSlotUsesDynamicLimit(t *testing.T) {
	var s *Server
	s = capacityServer(Config{
		MaxJobs: 2, MaxSessions: 10,
		SessionMemMB: 100, SessionMemSafety: 1, SessionMemReserveMB: 1,
	}, func() capacityInputs {
		used := atomic.LoadInt64(&s.sessions)
		avail := int64(250) - used*100
		if avail < 0 {
			avail = 0
		}
		return capacityInputs{HostAvailMB: avail, CgroupHeadroomMB: -1}
	})
	// 初始余量 250-1=249，按 100MB/会话只放得下 2 个。
	if !s.tryAcquireSessionSlot() || !s.tryAcquireSessionSlot() {
		t.Fatal("动态容量应允许前两个会话")
	}
	if s.tryAcquireSessionSlot() {
		t.Fatal("内存余量耗尽后不应继续放会话")
	}
	s.releaseSession()
	s.releaseSession()
}

func TestQueuedSessionWakesWhenCapacityGrows(t *testing.T) {
	var avail int64 = 100
	var s *Server
	s = capacityServer(Config{
		MaxJobs: 2, MaxSessions: 10,
		SessionMemMB: 100, SessionMemSafety: 1, SessionMemReserveMB: 1,
	}, func() capacityInputs {
		return capacityInputs{HostAvailMB: atomic.LoadInt64(&avail), CgroupHeadroomMB: -1}
	})
	if !s.tryAcquireSessionSlot() {
		t.Fatal("第一个槽位应成功")
	}
	w := &slotWaiter{ready: make(chan struct{}), moved: make(chan struct{}, 1)}
	s.qmu.Lock()
	s.waiters = append(s.waiters, w)
	s.qmu.Unlock()
	if s.tryTakeQueuedSlot(w) {
		t.Fatal("余量没变时不应唤醒排队者")
	}
	atomic.StoreInt64(&avail, 250)
	if !s.tryTakeQueuedSlot(w) {
		t.Fatal("余量增加后队首应直接拿到槽位")
	}
	if got := atomic.LoadInt64(&s.sessions); got != 2 {
		t.Fatalf("槽位计数不对: %d", got)
	}
}

func TestHealthReportsDynamicCapacity(t *testing.T) {
	s := capacityServer(Config{
		Token: testToken, Name: "t", MaxJobs: 2, MaxSessions: 9, AllowSession: true,
		SessionMemMB: 100, SessionMemSafety: 1, SessionMemReserveMB: 512,
	}, func() capacityInputs {
		return capacityInputs{HostAvailMB: 1000, CgroupHeadroomMB: -1}
	})
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	h := healthOf(t, ts)
	// 1000-512=488，488/100=4，初始 0 个 -> 4；9 是配置硬顶。
	if h.MaxSessions != 4 || h.MaxSessionsCap != 9 {
		t.Fatalf("health 应区分有效上限与硬顶: %+v", h)
	}
	if h.CapacityMode != "dynamic" || h.SessionMemMB != 100 || h.MemBudgetMB != 488 {
		t.Fatalf("health 动态容量字段不对: %+v", h)
	}
}

func TestSessionsSnapshotReportsEffectiveMax(t *testing.T) {
	s := capacityServer(Config{
		MaxJobs: 2, MaxSessions: 9,
		SessionMemMB: 100, SessionMemSafety: 1, SessionMemReserveMB: 1,
	}, func() capacityInputs {
		return capacityInputs{HostAvailMB: 250, CgroupHeadroomMB: -1}
	})
	// 249/100=2，初始 0 个 -> 有效上限 2，配置硬顶 9。
	if got := s.sessionsSnapshot().Max; got != 2 {
		t.Fatalf("sessions 列表应报有效上限: %d", got)
	}
}
