package main

// 策略目录多 group 热加载回归：enroll 新设备带来的新 listen.relay 端口
// 必须在运行期补建 group；坏策略只能保持现状，不能关掉在服务的 group。

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stickland1101/bridge/internal/executor"
	"github.com/stickland1101/bridge/internal/relay"
	"github.com/stickland1101/bridge/internal/relayctl"
)

func TestRelayGroupNewDeviceJoinsExistingGroupWithOwnToken(t *testing.T) {
	dir := t.TempDir()
	ports := hotloadFreePorts(t, 3)
	relayPort, backendA, backendB := ports[0], ports[1], ports[2]

	writeHotloadPolicy(t, dir, "device-a", "enroll-hot-token-a-0123456789", relayPort, backendA)
	pols, err := executor.LoadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	set, err := newRelayGroupSet(pols, relayGroupOptions{PolicyDir: dir}, relayctl.NewControl(), relay.NewAddrLocks(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer set.closeAll()
	g := set.byPort[relayPort]
	if g == nil {
		t.Fatalf("缺少 relay=%d group", relayPort)
	}

	writeHotloadPolicy(t, dir, "device-b", "enroll-hot-token-b-0123456789", relayPort, backendB)
	added, _ := g.rs.SyncBackends()
	found := false
	for _, n := range added {
		if n == "device-b" {
			found = true
		}
	}
	if !found {
		t.Fatalf("同 group 新设备应被热加载进来，added=%v", added)
	}
	if err := tryHotloadRegister(t, "ws://"+g.listen+relay.RegisterPath, "device-b", "enroll-hot-token-b-0123456789"); err != nil {
		t.Fatalf("新设备应能用自己的 token 注册: %v", err)
	}
}

func TestRelayGroupSetReconcileAddsEnrolledNewRelayPort(t *testing.T) {
	dir := t.TempDir()
	ports := hotloadFreePorts(t, 4)
	relayA, backendA, relayB, backendB := ports[0], ports[1], ports[2], ports[3]

	writeHotloadPolicy(t, dir, "device-a", "enroll-port-token-a-0123456789", relayA, backendA)
	pols, err := executor.LoadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	control := relayctl.NewControl()
	set, err := newRelayGroupSet(pols, relayGroupOptions{PolicyDir: dir}, control, relay.NewAddrLocks(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer set.closeAll()
	if len(set.groups) != 1 || set.byPort[relayA] == nil {
		t.Fatalf("初始应只有 relay=%d 一个 group: %+v", relayA, set.byPort)
	}
	first := set.byPort[relayA]

	// 幂等：同一份目录再 reconcile 不得重复建/替换 group。
	set.reconcile(control)
	if len(set.groups) != 1 || set.byPort[relayA] != first {
		t.Fatalf("重复 reconcile 不应新建/替换 group: groups=%d", len(set.groups))
	}

	// 模拟 enroll：只写新策略（带一个启动时不存在的 relay 端口）。
	writeHotloadPolicy(t, dir, "device-b", "enroll-port-token-b-0123456789", relayB, backendB)
	set.reconcile(control)

	gB := set.byPort[relayB]
	if gB == nil {
		t.Fatalf("reconcile 后应出现 relay=%d 的 group（实际 %+v）", relayB, set.byPort)
	}
	if len(set.groups) != 2 {
		t.Fatalf("应有 2 个 group，实际 %d", len(set.groups))
	}
	if st := groupBackendStatus(t, gB, "device-b"); !st.Listen {
		t.Fatalf("新 group 的后端应已监听: %+v", st)
	}
	if err := tryHotloadRegister(t, "ws://"+gB.listen+relay.RegisterPath, "device-b", "enroll-port-token-b-0123456789"); err != nil {
		t.Fatalf("新 relay 端口应能免重启注册: %v", err)
	}
}

func TestRelayGroupSetReconcileKeepsGroupsOnBadPolicy(t *testing.T) {
	dir := t.TempDir()
	ports := hotloadFreePorts(t, 4)
	relayA, backendA, relayB, backendB := ports[0], ports[1], ports[2], ports[3]

	writeHotloadPolicy(t, dir, "device-a", "enroll-bad-token-a-0123456789", relayA, backendA)
	pols, err := executor.LoadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	control := relayctl.NewControl()
	set, err := newRelayGroupSet(pols, relayGroupOptions{PolicyDir: dir}, control, relay.NewAddrLocks(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer set.closeAll()

	if err := os.WriteFile(filepath.Join(dir, "broken.json"), []byte("{not-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	set.reconcile(control)
	if len(set.groups) != 1 || set.byPort[relayA] == nil {
		t.Fatalf("坏策略不应关掉/替换现有 group: %+v", set.byPort)
	}
	if set.byPort[relayB] != nil {
		t.Fatalf("坏策略时不应补建新 group")
	}

	if err := os.Remove(filepath.Join(dir, "broken.json")); err != nil {
		t.Fatal(err)
	}
	writeHotloadPolicy(t, dir, "device-b", "enroll-bad-token-b-0123456789", relayB, backendB)
	set.reconcile(control)
	if set.byPort[relayB] == nil || len(set.groups) != 2 {
		t.Fatalf("策略修好后应恢复补建: groups=%d", len(set.groups))
	}
}
