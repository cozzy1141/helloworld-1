package sched

import (
	"path/filepath"
	"testing"
	"time"
)

func queuedReapConfig(root string, sig *fakeSignaler, api *fakeCodegAPI) ReapConfig {
	cfg := baseReapConfig(root, filepath.Join(root, "state.json"), sig)
	cfg.DisconnectZombies = true
	cfg.ZombieMinAge = 60 * time.Second
	cfg.DisconnectQueued = true
	cfg.QueuedTimeout = 120 * time.Second
	cfg.CodegAPI = api
	return cfg
}

// adapter 还活着、但它拉起的 agent 已经退出、线程已超时：应断开连接。
func TestReapDisconnectsQueuedIdleAdapter(t *testing.T) {
	root := newFakeProcRoot(t, testNow, testBtime)
	uuid := "11111111-2222-3333-4444-555555555555"
	addCodeg(t, root, nil)
	addZombieThread(t, root, 100, 150, uuid[:6], 900)
	// adapter：codeg 直系子进程，仍存活。
	writeFakeProc(t, root, fakeProc{
		PID: 300, PPID: 100, Comm: "node",
		Argv: []string{"node", "claude-agent-acp"}, Caller: uuid,
		StartTicks: ageTicks(testNow, testBtime, 900),
	})
	sig := newFakeSignaler(root)
	api := &fakeCodegAPI{conns: []CodegConnection{{ID: uuid, Status: "connected"}}}
	rep, err := ReapCodegAdapters(queuedReapConfig(root, sig, api))
	if err != nil {
		t.Fatal(err)
	}
	if rep.Queued != 1 || rep.Disconnected != 1 {
		t.Fatalf("queued/disconnected = %d/%d, want 1/1; rep=%+v", rep.Queued, rep.Disconnected, rep)
	}
	if len(api.disconnected) != 1 || api.disconnected[0] != uuid {
		t.Fatalf("disconnect = %v, want [%s]", api.disconnected, uuid)
	}
}

// adapter 与 agent 都活着：健康会话，绝不能断开。
func TestReapKeepsQueuedWhenAgentAlive(t *testing.T) {
	root := newFakeProcRoot(t, testNow, testBtime)
	uuid := "22222222-3333-4444-5555-666666666666"
	addCodeg(t, root, nil)
	addZombieThread(t, root, 100, 150, uuid[:6], 900)
	writeFakeProc(t, root, fakeProc{
		PID: 300, PPID: 100, Comm: "node",
		Argv: []string{"node", "claude-agent-acp"}, Caller: uuid,
		StartTicks: ageTicks(testNow, testBtime, 900),
	})
	writeFakeProc(t, root, fakeProc{
		PID: 400, PPID: 300, Comm: "bridge",
		Argv: []string{"bridge", "claude"}, Caller: uuid,
		StartTicks: ageTicks(testNow, testBtime, 900),
	})
	sig := newFakeSignaler(root)
	api := &fakeCodegAPI{conns: []CodegConnection{{ID: uuid, Status: "prompting"}}}
	rep, err := ReapCodegAdapters(queuedReapConfig(root, sig, api))
	if err != nil {
		t.Fatal(err)
	}
	if rep.Queued != 0 || len(api.disconnected) != 0 {
		t.Fatalf("healthy session disconnected: %+v calls=%v", rep, api.disconnected)
	}
}

// 线程太新（< QueuedTimeout）：给 agent 启动/握手留窗口，不碰。
func TestReapQueuedRespectsTimeout(t *testing.T) {
	root := newFakeProcRoot(t, testNow, testBtime)
	uuid := "33333333-4444-5555-6666-777777777777"
	addCodeg(t, root, nil)
	addZombieThread(t, root, 100, 150, uuid[:6], 30) // < 120s
	writeFakeProc(t, root, fakeProc{
		PID: 300, PPID: 100, Comm: "node",
		Argv: []string{"node", "claude-agent-acp"}, Caller: uuid,
		StartTicks: ageTicks(testNow, testBtime, 30),
	})
	sig := newFakeSignaler(root)
	api := &fakeCodegAPI{conns: []CodegConnection{{ID: uuid, Status: "connected"}}}
	rep, err := ReapCodegAdapters(queuedReapConfig(root, sig, api))
	if err != nil {
		t.Fatal(err)
	}
	if rep.Queued != 0 || len(api.disconnected) != 0 {
		t.Fatalf("young queued connection disconnected: %+v calls=%v", rep, api.disconnected)
	}
}

// adapter 已死：交给僵尸回收路径，排队兜底不应重复计数。
func TestReapQueuedSkipsZombie(t *testing.T) {
	root := newFakeProcRoot(t, testNow, testBtime)
	uuid := "44444444-5555-6666-7777-888888888888"
	addCodeg(t, root, nil)
	addZombieThread(t, root, 100, 150, uuid[:6], 900)
	// 只有继承 Caller 的孤儿后代，没有 adapter。
	writeFakeProc(t, root, fakeProc{
		PID: 300, PPID: 1, Comm: "sleep",
		Argv: []string{"/bin/sleep", "600"}, Caller: uuid,
		StartTicks: ageTicks(testNow, testBtime, 900),
	})
	sig := newFakeSignaler(root)
	api := &fakeCodegAPI{conns: []CodegConnection{{ID: uuid, Status: "connected"}}}
	rep, err := ReapCodegAdapters(queuedReapConfig(root, sig, api))
	if err != nil {
		t.Fatal(err)
	}
	if rep.Queued != 0 {
		t.Fatalf("zombie double-counted as queued: %+v", rep)
	}
	if rep.Zombies != 1 || rep.Disconnected != 1 {
		t.Fatalf("zombie not handled: %+v", rep)
	}
}
