package executor

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func mustPolicy(t *testing.T, doc string) Policy {
	t.Helper()
	var p Policy
	if err := json.Unmarshal([]byte(doc), &p); err != nil {
		t.Fatal(err)
	}
	p.normalize()
	return p
}

func TestStatusSnapshotSchemaResident(t *testing.T) {
	now := time.Date(2026, 12, 6, 2, 0, 0, 0, time.UTC)
	p := mustPolicy(t, `{"version":2,"name":"prized","kind":"resident","provider":"prized",
		"token_file":"/tmp/x.token","region":"eu-west","size":"s-2vcpu",
		"onboard":{"provisioner":"manual","instance_id":"box-42"},
		"roots":["/work"],"sessions":{"max":2},"listen":{"backend":19021,"relay":18883}}`)
	snap := p.StatusSnapshotFor("planned", nil, now, []StatusEvent{p.NewStatusEvent(now, EventOnboard, "planned")})
	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`"provider":"prized"`, `"kind":"resident"`, `"updated_at":"2026-12-06T02:00:00Z"`,
		`"name":"prized"`, `"state":"planned"`, `"health_ok":false`, `"load":0`, `"mem_pct":0`,
		`"sessions":{"active":0,"max":2}`, `"lease":null`, `"balance":null`,
		`"region":"eu-west"`, `"size":"s-2vcpu"`, `"instance_id":"box-42"`,
		`"events":[{"ts":"2026-12-06T02:00:00Z","event":"onboard","backend":"prized","detail":"planned"}]`,
	} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("状态 JSON 缺 %s:\n%s", want, raw)
		}
	}
}

func TestStatusSnapshotHealthAndLease(t *testing.T) {
	now := time.Now()
	leased := mustPolicy(t, `{"version":2,"name":"kb","kind":"kaggle","provider":"kaggle",
		"token_file":"/tmp/x.token","lease_file":"/tmp/lease.json","listen":{"backend":19006,"relay":18882}}`)
	hv := &HealthView{OK: true, Load1: 1.5, MemTotalMB: 10000, MemAvailMB: 2500, Sessions: 1, MaxSessions: 2,
		HasLease: true, LeaseRole: "active", LeaseRemainS: 3600, LeaseExpiresAt: 1799999999}
	snap := leased.StatusSnapshotFor("registered", hv, now, nil)
	bs := snap.Backends[0]
	if !bs.HealthOK || bs.Load != 1.5 || bs.MemPct != 75 || bs.Sessions.Active != 1 || bs.Sessions.Max != 2 {
		t.Fatalf("健康投影错: %+v", bs)
	}
	if bs.Lease == nil || bs.Lease.Role != "active" || bs.Lease.RemainingS != 3600 || bs.Lease.ExpiresAt != 1799999999 {
		t.Fatalf("leased 应填 lease: %+v", bs.Lease)
	}
	if bs.Balance != nil {
		t.Fatalf("balance 无数据源应为 nil: %+v", bs.Balance)
	}
	// resident 即使给了租约视图也恒 null。
	res := mustPolicy(t, `{"version":2,"name":"vps","kind":"resident","provider":"vps",
		"token_file":"/tmp/x.token","listen":{"backend":19030,"relay":18890}}`)
	if got := res.StatusSnapshotFor("registered", hv, now, nil); got.Backends[0].Lease != nil {
		t.Fatalf("resident lease 必须 null: %+v", got.Backends[0].Lease)
	}
	if snap.Kind != "leased" || res.StatusSnapshotFor("x", nil, now, nil).Kind != "resident" {
		t.Fatalf("kind 归一错: %s / %s", snap.Kind, res.StatusSnapshotFor("x", nil, now, nil).Kind)
	}
}

func TestLifecycleLogSchema(t *testing.T) {
	now := time.Date(2026, 12, 6, 2, 0, 0, 0, time.UTC)
	p := mustPolicy(t, `{"version":2,"name":"prized","kind":"resident","provider":"prized",
		"token_file":"/tmp/x.token","listen":{"backend":19021,"relay":18883}}`)
	l := p.NewLifecycleLog(now, "info", EventOnboard, "planned")
	var m map[string]any
	if err := json.Unmarshal([]byte(l.LogLine()), &m); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"ts", "level", "provider", "backend", "kind", "event", "msg"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("日志缺字段 %s: %v", k, m)
		}
	}
	if _, ok := m["session_id"]; ok {
		t.Fatalf("空 session_id 应省略: %v", m)
	}
	l.SessionID = "sid-1"
	if !strings.Contains(l.LogLine(), `"session_id":"sid-1"`) {
		t.Fatalf("session_id 应出现: %s", l.LogLine())
	}
	for _, e := range []string{"onboard", "register", "health", "drain", "migrate", "offboard", "error", "info"} {
		if !ValidLifecycleEvent(e) {
			t.Fatalf("%s 应合法", e)
		}
	}
	if ValidLifecycleEvent("bogus") {
		t.Fatal("bogus 应不合法")
	}
}

func TestPlanStatusAndLogsAlignment(t *testing.T) {
	now := time.Date(2026, 12, 6, 2, 0, 0, 0, time.UTC)
	plan, err := PlanOnboard(OnboardOptions{Provider: "prized", Name: "prized", Now: now}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if plan.Status.Provider != "prized" || plan.Status.Kind != "resident" ||
		plan.Status.Backends[0].State != "planned" || plan.Status.Backends[0].Lease != nil {
		t.Fatalf("onboard 状态: %+v", plan.Status)
	}
	if len(plan.Logs) != 1 || plan.Logs[0].Event != EventOnboard || plan.Logs[0].TS != "2026-12-06T02:00:00Z" {
		t.Fatalf("onboard 日志: %+v", plan.Logs)
	}
	off := PlanOffboard(plan.Policy)
	if off.Status.Backends[0].State != "draining" {
		t.Fatalf("offboard 状态应 draining: %+v", off.Status.Backends[0])
	}
	want := []string{EventDrain, EventMigrate, EventOffboard}
	if len(off.Logs) != 3 {
		t.Fatalf("offboard 日志条数: %+v", off.Logs)
	}
	for i, w := range want {
		if off.Logs[i].Event != w || off.Status.Events[i].Event != w {
			t.Fatalf("第 %d 条应 %s: log=%+v ev=%+v", i, w, off.Logs[i], off.Status.Events[i])
		}
	}
}
