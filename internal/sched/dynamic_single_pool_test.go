package sched

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// 单池切流验收（fail-first）：dynamic_pools=[colab] 时只有 colab 池内按动态
// 打分重排并回填其 legacy 位置；非池候选位置逐字不变；固定 order 不再决定池内序。
func TestApplyDynamicPoolsSinglePoolOnly(t *testing.T) {
	strong := DynamicInput{Index: 3, Name: "colab-strong", Source: DynamicSourceColab,
		CPUCores: 8, MemTotalMB: 16384, MemAvailMB: 12288, Load1: 0.1,
		Sessions: 0, MaxSessions: 8, UptimeS: 7200, LeaseRemainingS: 20000,
		SpawnSuccess: 0.95, OS: "linux", AdapterFits: true}
	weak := DynamicInput{Index: 1, Name: "colab-weak", Source: DynamicSourceColab,
		CPUCores: 2, MemTotalMB: 8192, MemAvailMB: 1024, Load1: 3.5,
		Sessions: 3, MaxSessions: 4, UptimeS: 600, LeaseRemainingS: 300,
		Failures: 2, SpawnSuccess: 0.3, OS: "linux", AdapterFits: true}
	legacy := []DynamicInput{
		{Index: 0, Name: "kaggle-a", Source: "kaggle", SpawnSuccess: -1},
		weak,
		{Index: 2, Name: "unicom", Source: DynamicSourceResident, SpawnSuccess: -1},
		strong,
	}
	got := ApplyDynamicPools(legacy, []string{"colab"}, 1000)
	if names := strings.Join(got.NewNames, ","); names != "kaggle-a,colab-strong,unicom,colab-weak" {
		t.Fatalf("单池 applied 后应只重排池内并回填位置，实际 %s（old=%v）", names, got.OldNames)
	}
	if got.Selected != "kaggle-a" || !got.Changed {
		t.Fatalf("selected/changed 不对：%+v", got)
	}
	if len(got.PoolDecisions) != 2 {
		t.Fatalf("池成员决策应为 2 台，实际 %d", len(got.PoolDecisions))
	}
	line := got.Line()
	for _, want := range []string{"DYN-APPLIED", "pools=[colab]", "selected=kaggle-a", "changed=true", "reason="} {
		if !strings.Contains(line, want) {
			t.Fatalf("DYN-APPLIED 行缺 %q：%s", want, line)
		}
	}
	// 池成员决策行必须可回放（decision log 真行证据）。
	lines := []string{}
	for _, d := range got.PoolDecisions {
		lines = append(lines, d.Line())
	}
	if _, err := ReplayDynamicLines(lines); err != nil {
		t.Fatalf("池成员 DYN-ROUTE 不可回放：%v\n%s", err, strings.Join(lines, "\n"))
	}
}

// local 永不入池：pools 误含 local 也忽略，local 位置不变、不进池决策。
func TestApplyDynamicPoolsLocalNeverPooled(t *testing.T) {
	legacy := []DynamicInput{
		{Index: 0, Name: "local", Source: DynamicSourceResident, Local: true, SpawnSuccess: -1},
		{Index: 1, Name: "colab-a", Source: DynamicSourceColab, CPUCores: 4,
			MemAvailMB: 4096, MaxSessions: 4, LeaseRemainingS: 7200, SpawnSuccess: -1, OS: "linux", AdapterFits: true},
	}
	got := ApplyDynamicPools(legacy, []string{"local", "colab"}, 1000)
	if got.NewNames[0] != "local" {
		t.Fatalf("local 位置不得被单池重排改动：%v", got.NewNames)
	}
	for _, d := range got.PoolDecisions {
		if d.Input.Local || d.Input.Name == "local" {
			t.Fatalf("local 不得进池决策：%s", d.Line())
		}
	}
	if strings.Contains(got.Line(), "local") && !strings.Contains(got.Line(), "pools=[colab]") {
		t.Fatalf("pools 应剔除 local：%s", got.Line())
	}
}

// UNKNOWN/缺数据池成员只降权不排除（不误杀）。
func TestApplyDynamicPoolsUnknownNotExcluded(t *testing.T) {
	legacy := []DynamicInput{
		{Index: 0, Name: "colab-mystery", Source: DynamicSourceColab, SpawnSuccess: -1, LeaseRemainingS: -1},
		{Index: 1, Name: "colab-known", Source: DynamicSourceColab, CPUCores: 4,
			MemAvailMB: 8192, MaxSessions: 4, UptimeS: 3600, LeaseRemainingS: 7200,
			SpawnSuccess: 0.9, OS: "linux", AdapterFits: true},
	}
	got := ApplyDynamicPools(legacy, []string{"colab"}, 1000)
	if len(got.NewNames) != 2 || len(got.PoolDecisions) != 2 {
		t.Fatalf("UNKNOWN 池成员不得被排除：new=%v decisions=%d", got.NewNames, len(got.PoolDecisions))
	}
	if got.NewNames[0] != "colab-known" {
		t.Fatalf("已知强者应在前，实际 %v", got.NewNames)
	}
}

// dynamic_pools 非空即 applied（implies enabled）；env=0 逃生覆盖。
func TestDynamicPoolsImpliesEnabledAndEscape(t *testing.T) {
	rp := RoutingPolicy{DynamicPools: []string{"colab"}}
	t.Setenv("BRIDGE_ROUTING_DYNAMIC", "")
	if !rp.DynamicEnabled() {
		t.Fatal("dynamic_pools 非空应即启用（单池 applied 配置一处真相）")
	}
	t.Setenv("BRIDGE_ROUTING_DYNAMIC", "0")
	if rp.DynamicEnabled() {
		t.Fatal("env=0 逃生必须覆盖 dynamic_pools")
	}
	t.Setenv("BRIDGE_ROUTING_DYNAMIC", "")
	if (RoutingPolicy{}).DynamicEnabled() {
		t.Fatal("零值策略不得启用动态（旧行为逐字不变）")
	}
	if !rp.DynamicPoolApplied(DynamicSourceColab, false) ||
		rp.DynamicPoolApplied("kaggle", false) ||
		rp.DynamicPoolApplied(DynamicSourceColab, true) {
		t.Fatal("DynamicPoolApplied 判定不对（池外/local 必须 false）")
	}
}

// decide 真路径：单池 applied 后固定 order 不再决定池内序，且打 decision log 真行；
// env=0 逃生切回旧序。
func TestRankCandidatesSinglePoolAppliedAndEscape(t *testing.T) {
	mk := func(name string, memAvail int64, load float64, sessions int64) Candidate {
		return Candidate{Name: name, Healthy: true, CanSession: true, CanAgent: true,
			CPU: 4, MemTotalMB: 16384, MemAvailMB: memAvail, Load1: load,
			Sessions: sessions, MaxSessions: 8}
	}
	cs := []Candidate{mk("r-weak", 1024, 3.5, 7), mk("r-strong", 12288, 0.1, 0)}
	p := testPolicy()
	p.Routing.Order = []string{"r-weak", "r-strong"} // 固定序把弱者放第一
	p.Routing.DynamicPools = []string{DynamicSourceResident}
	m := &Manager{Policy: p}

	var logs []string
	prev := DynamicLogf
	DynamicLogf = func(f string, a ...any) { logs = append(logs, fmt.Sprintf(f, a...)) }
	t.Cleanup(func() { DynamicLogf = prev })

	t.Setenv("BRIDGE_ROUTING_DYNAMIC", "")
	out := m.rankCandidates(cs, true, 0, true, "", time.Unix(1000, 0))
	if len(out) != 2 || out[0].Name != "r-strong" {
		t.Fatalf("单池 applied 后动态打分应压过固定 order，实际 %+v", out)
	}
	joined := strings.Join(logs, "\n")
	if !strings.Contains(joined, "DYN-APPLIED pools=[resident] selected=r-strong") ||
		!strings.Contains(joined, "DYN-ROUTE candidate=r-strong") {
		t.Fatalf("decide 路径缺 decision log 真行：\n%s", joined)
	}

	t.Setenv("BRIDGE_ROUTING_DYNAMIC", "0")
	out = m.rankCandidates(cs, true, 0, true, "", time.Unix(1000, 0))
	if len(out) != 2 || out[0].Name != "r-weak" {
		t.Fatalf("逃生 env=0 应切回固定 order（r-weak 第一），实际 %+v", out)
	}
}
