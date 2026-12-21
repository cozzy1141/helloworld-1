package sched

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// 加权 MB 预算：不是按 CLI 个数，而是按 agent 权重/租约成本求和。
func TestLocalWeightedMBBudgetBlocksOverBudget(t *testing.T) {
	p := DefaultPolicy()
	p.Mode = ModeEnforce
	p.Local.OverflowNoExecutor = boolPtr(false)
	p.Local.AgentCostMB = map[string]int64{"claude": 300, "pi": 100}
	p.Local.AgentWeightMB = map[string]int64{"claude": 300, "pi": 400}
	p.Local.MaxLocalMB = 600
	p.Agents["claude"] = AgentPolicy{Home: "local", Spill: "none"}
	p.Agents["pi"] = AgentPolicy{Home: "local", Spill: "none"}
	m, _ := newTestManager(t, p, testUsage(2000, 400, 0, 0))
	cands := []Candidate{testCandidate("agent", 2600, 2400, 200)}

	d1, err := m.Decide(Request{Key: "sid:m1", Agent: "claude", RemoteCapable: true, Candidates: cands})
	if err != nil || d1.Mode != DecisionLocal {
		t.Fatalf("first claude should fit (300<=600): mode=%s reason=%s err=%v", d1.Mode, d1.Reason, err)
	}
	d2, err := m.Decide(Request{Key: "sid:m2", Agent: "pi", RemoteCapable: true, Candidates: cands})
	if err != nil {
		t.Fatal(err)
	}
	if d2.Mode != DecisionQueue || d2.WaitReason != WaitReasonResourcePressureMem {
		t.Fatalf("claude 300 + pi weight 400 > 600 must queue by weighted MB: mode=%s reason=%s wait=%s", d2.Mode, d2.Reason, d2.WaitReason)
	}
}

// CPU 核预算：按 agent CPU 权重与 adapter 权重累加，而不是个数。
func TestLocalCPUCoreBudgetWeighted(t *testing.T) {
	p := DefaultPolicy()
	p.Mode = ModeEnforce
	p.Local.OverflowNoExecutor = boolPtr(false)
	p.Local.AgentCostMB = map[string]int64{"claude": 10, "pi": 10}
	p.Local.AgentCPUCores = map[string]float64{"claude": 1.0, "pi": 0.5}
	p.Local.MaxLocalCPUCores = 1.5
	p.Agents["claude"] = AgentPolicy{Home: "local", Spill: "none"}
	p.Agents["pi"] = AgentPolicy{Home: "local", Spill: "none"}
	m, _ := newTestManager(t, p, testUsage(2000, 400, 0, 0))
	cands := []Candidate{testCandidate("agent", 2600, 2400, 200)}

	if d, _ := m.Decide(Request{Key: "sid:c1", Agent: "claude", RemoteCapable: true, Candidates: cands}); d.Mode != DecisionLocal {
		t.Fatalf("claude (1 core) should fit: %+v", d)
	}
	if d, _ := m.Decide(Request{Key: "sid:c2", Agent: "pi", RemoteCapable: true, Candidates: cands}); d.Mode != DecisionLocal {
		t.Fatalf("pi (0.5 core) should fit exactly at 1.5: %+v", d)
	}
	d3, _ := m.Decide(Request{Key: "sid:c3", Agent: "pi", RemoteCapable: true, Candidates: cands})
	if d3.Mode != DecisionQueue || d3.WaitReason != WaitReasonResourcePressureCPU {
		t.Fatalf("third pi would reach 2.0 > 1.5 cores, want cpu queue: mode=%s wait=%s", d3.Mode, d3.WaitReason)
	}
}

// waiting_token 豁免僵尸回收；waiting_exec 走排队回收；executing 不按排队空转回收。
func TestReapWaitingTokenExemptAndWaitExecSegmented(t *testing.T) {
	t.Run("waiting_token_zombie_exempt", func(t *testing.T) {
		root := newFakeProcRoot(t, testNow, testBtime)
		uuid := "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb"
		addCodeg(t, root, nil)
		addZombieThread(t, root, 100, 150, uuid[:6], 900)
		writeFakeProc(t, root, fakeProc{PID: 300, PPID: 1, Comm: "sleep",
			Argv: []string{"/bin/sleep", "600"}, Caller: uuid,
			StartTicks: ageTicks(testNow, testBtime, 900)})
		sig := newFakeSignaler(root)
		api := &fakeCodegAPI{conns: []CodegConnection{{ID: uuid, Status: "connected", WaitingToken: true}}}
		rep, err := ReapCodegAdapters(zombieReapConfig(root, sig, api))
		if err != nil {
			t.Fatal(err)
		}
		if rep.Zombies != 0 || rep.Disconnected != 0 || rep.WaitTokenExempt != 1 {
			t.Fatalf("waiting_token must be exempt from zombie reclaim: %+v calls=%v", rep, api.disconnected)
		}
	})

	t.Run("waiting_exec_is_reclaimed", func(t *testing.T) {
		root := newFakeProcRoot(t, testNow, testBtime)
		uuid := "cccccccc-1111-2222-3333-dddddddddddd"
		addCodeg(t, root, nil)
		addZombieThread(t, root, 100, 150, uuid[:6], 900)
		writeFakeProc(t, root, fakeProc{PID: 300, PPID: 100, Comm: "node",
			Argv: []string{"node", "claude-agent-acp"}, Caller: uuid,
			StartTicks: ageTicks(testNow, testBtime, 900)})
		sig := newFakeSignaler(root)
		api := &fakeCodegAPI{conns: []CodegConnection{{ID: uuid, Status: "connected", WaitPhase: WaitPhaseExec}}}
		rep, err := ReapCodegAdapters(queuedReapConfig(root, sig, api))
		if err != nil {
			t.Fatal(err)
		}
		if rep.WaitExec != 1 || rep.Queued != 1 || rep.Disconnected != 1 {
			t.Fatalf("waiting_exec should be segmented and reclaimed: %+v calls=%v", rep, api.disconnected)
		}
	})

	t.Run("waiting_token_queued_exempt", func(t *testing.T) {
		root := newFakeProcRoot(t, testNow, testBtime)
		uuid := "eeeeeeee-1111-2222-3333-ffffffffffff"
		addCodeg(t, root, nil)
		addZombieThread(t, root, 100, 150, uuid[:6], 900)
		writeFakeProc(t, root, fakeProc{PID: 300, PPID: 100, Comm: "node",
			Argv: []string{"node", "claude-agent-acp"}, Caller: uuid,
			StartTicks: ageTicks(testNow, testBtime, 900)})
		sig := newFakeSignaler(root)
		api := &fakeCodegAPI{conns: []CodegConnection{{ID: uuid, Status: "waiting_token"}}}
		rep, err := ReapCodegAdapters(queuedReapConfig(root, sig, api))
		if err != nil {
			t.Fatal(err)
		}
		if rep.Queued != 0 || rep.Disconnected != 0 || rep.WaitTokenExempt != 1 {
			t.Fatalf("waiting_token queued must be exempt: %+v calls=%v", rep, api.disconnected)
		}
	})

	t.Run("executing_not_queued_idle", func(t *testing.T) {
		root := newFakeProcRoot(t, testNow, testBtime)
		uuid := "12345678-1111-2222-3333-123456789abc"
		addCodeg(t, root, nil)
		addZombieThread(t, root, 100, 150, uuid[:6], 900)
		writeFakeProc(t, root, fakeProc{PID: 300, PPID: 100, Comm: "node",
			Argv: []string{"node", "claude-agent-acp"}, Caller: uuid,
			StartTicks: ageTicks(testNow, testBtime, 900)})
		sig := newFakeSignaler(root)
		api := &fakeCodegAPI{conns: []CodegConnection{{ID: uuid, Status: "connected", WaitPhase: WaitPhaseExecuting}}}
		rep, err := ReapCodegAdapters(queuedReapConfig(root, sig, api))
		if err != nil {
			t.Fatal(err)
		}
		if rep.Executing != 1 || rep.Queued != 0 || rep.Disconnected != 0 {
			t.Fatalf("executing must not be reclaimed as queued idle: %+v calls=%v", rep, api.disconnected)
		}
	})
}

// fail-open 记账：内存未知与账本写失败都放行，但必须计入 fail-open 并带原因。
func TestAdmissionFailOpenAccounted(t *testing.T) {
	p := PlateauPolicy{}
	p.normalize()
	l := NewAdmissionLedger("", p)
	now := time.Unix(1790000000, 0)
	l.Now = func() time.Time { return now }
	res := l.Admit(AdmitRequest{Kind: AdmissionKindDispatch, ID: "unknown", Now: now}, LocalUsage{})
	if !res.Admitted || !res.FailOpen || res.FailOpenReason != "mem_unknown" {
		t.Fatalf("unknown mem should fail-open with accounting: %+v", res)
	}
	st := l.Status(LocalUsage{}, 0, now)
	if st.FailOpenCount != 1 || st.LastFailOpenReason != "mem_unknown" || st.LastFailOpenMS == 0 {
		t.Fatalf("fail-open not accounted in status: %+v", st)
	}

	// 状态路径是目录：写状态失败也必须放行并记账。
	badPath := filepath.Join(t.TempDir(), "state-is-dir")
	if err := os.Mkdir(badPath, 0o700); err != nil {
		t.Fatal(err)
	}
	bad := NewAdmissionLedger(badPath, p)
	bad.Now = func() time.Time { return now }
	u := LocalUsage{MemAvailMB: 4096}
	res2 := bad.Admit(AdmitRequest{Kind: AdmissionKindWake, ID: "statefail", Now: now}, u)
	if !res2.Admitted || !res2.FailOpen || res2.FailOpenReason == "" {
		t.Fatalf("state failure should fail-open with accounting: %+v", res2)
	}
	st2 := bad.Status(u, 0, now)
	if st2.FailOpenCount != 1 || st2.LastFailOpenReason == "" {
		t.Fatalf("state fail-open not accounted: %+v", st2)
	}
}
