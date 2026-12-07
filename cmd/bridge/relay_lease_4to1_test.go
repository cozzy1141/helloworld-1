package main

import (
	"context"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/executor"
	"github.com/stickland1101/bridge/internal/relay"
	"github.com/stickland1101/bridge/internal/tunnel"
	"github.com/stickland1101/bridge/internal/relayctl"
)

// writeNamedLeaseDoc 写一份指定文件名的租约文件，便于复刻生产文件布局。
func writeNamedLeaseDoc(t *testing.T, dir, name, doc string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

// leasedGroupFixture 用生产接线 newRelayGroup 起一组 leased 后端。
// relay 端口 0 让系统分配，避免测试间抢占固定端口。
func leasedGroupFixture(t *testing.T, pols []executor.Policy) (*relayGroup, string) {
	t.Helper()
	t.Setenv("BRIDGE_RELAY_LEASE_GRACE", "0")
	g, err := newRelayGroup(pols, t.TempDir(), 0, 0, relayctl.NewControl())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(g.close)
	reg := httptest.NewServer(g.rs.Handler())
	t.Cleanup(reg.Close)
	return g, "ws" + filepath.ToSlash(reg.URL)[4:] + relay.RegisterPath
}

// 4:1 前提 FAIL：生产形状下隧道名 kaggle-probe 与租约槽位名
// kaggle-balsercamps 不同；同名的 lease ID 活跃且未过期，必须允许注册。
// 旧语义要求 Backend==name，会把这条注册判为「无活跃租约」。
func TestRelayGroupLease4to1AcceptsSlotBackend(t *testing.T) {
	dir := t.TempDir()
	leasePath := writeNamedLeaseDoc(t, dir, "kaggle-lease.json", fmt.Sprintf(
		`{"version":1,"updated":%d,"leases":[`+
			`{"backend":"kaggle-balsercamps","id":"K1","status":"active","expires_at":%d}]}`,
		time.Now().Unix(), time.Now().Add(time.Hour).Unix()))
	pol, _ := relayGroupPolicy(t, dir, "kaggle-probe", 0, 0)
	pol.Kind = "kaggle"
	pol.Provider = "kaggle"
	pol.LeaseFile = leasePath
	g, regURL := leasedGroupFixture(t, []executor.Policy{pol})

	m, err := relay.DialWithLease(context.Background(), regURL, "kaggle-probe",
		"0123456789abcdefghijklmnopqrstuv", "K1",
		tunnel.Options{PingInterval: 50 * time.Millisecond})
	if err != nil {
		if r, ok := g.rs.LastReject(); ok {
			t.Fatalf("4:1 活跃租约应放行，实际拒绝 reason=%q: %v", r.Reason, err)
		}
		t.Fatalf("4:1 活跃租约应放行，实际失败: %v", err)
	}
	m.Close()
}
