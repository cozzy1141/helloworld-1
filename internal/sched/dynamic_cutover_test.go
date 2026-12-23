package sched

import (
	"strings"
	"testing"
)

// 来源权重是策略先验（不是实测资源）：云/常驻 3 > Kaggle 2 > Colab 1 >
// local -1。输入顺序故意倒置，避免靠下标取胜。
func TestDynamicSourceWeightsOrder(t *testing.T) {
	base := DynamicInput{
		CPUCores: 4, MemTotalMB: 8192, MemAvailMB: 4096, Load1: 0.2,
		Sessions: 1, MaxSessions: 4, UptimeS: 3600, SpawnSuccess: 0.8,
		OS: "linux", AdapterFits: true,
	}
	mk := func(idx int, name, source string, local bool) DynamicInput {
		in := base
		in.Index, in.Name, in.Source, in.Local = idx, name, source, local
		if source == DynamicSourceColab || source == "kaggle" {
			in.LeaseRemainingS = 7200
		}
		return in
	}
	got := RankDynamic([]DynamicInput{
		mk(0, "local", DynamicSourceResident, true),
		mk(1, "colab", DynamicSourceColab, false),
		mk(2, "kaggle", "kaggle", false),
		mk(3, "cloud", DynamicSourceResident, false),
	}, 1000)
	if names := strings.Join(DynamicNames(got), ","); names != "cloud,kaggle,colab,local" {
		t.Fatalf("来源权重顺序应为 cloud,kaggle,colab,local，实际 %s", names)
	}
	for _, d := range got {
		if !strings.Contains(d.Line(), "source_weight=") {
			t.Fatalf("决策行应可解释来源权重：%s", d.Line())
		}
	}
}

func TestDynamicSourceWeightValues(t *testing.T) {
	cases := []struct {
		source string
		local  bool
		want   int
	}{
		{DynamicSourceResident, false, 3},
		{"cloud", false, 3},
		{"kaggle", false, 2},
		{DynamicSourceColab, false, 1},
		{DynamicSourceResident, true, -1},
	}
	for _, c := range cases {
		if got := DynamicSourceWeight(c.source, c.local); got != c.want {
			t.Errorf("DynamicSourceWeight(%q, local=%v)=%d, want %d", c.source, c.local, got, c.want)
		}
	}
}

// 负数来源权重（local -1）不得进入真实派发；只有它一个候选时才保留兜底。
func TestDynamicNegativeWeightNotDispatched(t *testing.T) {
	base := DynamicInput{
		CPUCores: 4, MemTotalMB: 8192, MemAvailMB: 4096, Load1: 0.2,
		MaxSessions: 4, UptimeS: 3600, SpawnSuccess: 0.8, OS: "linux", AdapterFits: true,
	}
	local := base
	local.Index, local.Name, local.Source, local.Local = 0, "local", DynamicSourceResident, true
	colab := base
	colab.Index, colab.Name, colab.Source, colab.LeaseRemainingS = 1, "colab", DynamicSourceColab, 7200
	ds := RankDynamic([]DynamicInput{local, colab}, 1000)
	if names := strings.Join(DynamicNames(DynamicDispatchable(ds)), ","); strings.Contains(names, "local") {
		t.Fatalf("负数来源权重不应派发，实际 %s（全部决策 %v）", names, DynamicNames(ds))
	}
	only := RankDynamic([]DynamicInput{local}, 1000)
	if names := strings.Join(DynamicNames(DynamicDispatchable(only)), ","); names != "local" {
		t.Fatalf("唯一候选是兜底时必须保留，实际 %q", names)
	}
}

// 评分回放：决策行必须自带全部原始输入与 now，解析后重算分数应逐台一致。
func TestDynamicScoreReplayRoundTrip(t *testing.T) {
	inputs := []DynamicInput{
		{
			Index: 0, Name: "unicom", Source: DynamicSourceResident,
			Priority: 3, OrderIndex: 0, Wanted: true,
			CPUCores: 4, MemTotalMB: 8192, MemAvailMB: 4713, MemBudgetMB: 4096,
			Load1: 0.35, Sessions: 1, MaxSessions: 8, FreeSessions: 7, EstMB: 2048,
			UptimeS: 39 * 3600, SpawnSuccess: -1, OS: "windows", AdapterFits: true,
		},
		{
			Index: 1, Name: "colab-i", Source: DynamicSourceColab,
			Priority: 1, OrderIndex: -1,
			CPUCores: 4, MemTotalMB: 12288, MemAvailMB: 9216,
			Load1: 0.8, Sessions: 1, MaxSessions: 4, FreeSessions: 3, EstMB: 2048,
			UptimeS: 1800, LeaseRemainingS: 300, Failures: 1, CooldownUntil: 2000,
			SpawnSuccess: 0.75, OS: "linux", AdapterFits: false,
		},
		{
			Index: 2, Name: "local", Source: DynamicSourceResident, Local: true,
			CPUCores: 2, MemAvailMB: 2048, Load1: 0.1, MaxSessions: 0, SpawnSuccess: -1,
		},
	}
	now := int64(1500)
	ds := RankDynamic(inputs, now)
	lines := make([]string, 0, len(ds))
	for _, d := range ds {
		lines = append(lines, d.Line())
	}
	replayed, err := ReplayDynamicLines(lines)
	if err != nil {
		t.Fatalf("回放失败：%v\n%s", err, strings.Join(lines, "\n"))
	}
	if len(replayed) != len(ds) {
		t.Fatalf("回放条数=%d，原决策=%d", len(replayed), len(ds))
	}
	for i := range ds {
		if ds[i].Input.Name != replayed[i].Input.Name {
			t.Fatalf("回放顺序不一致：%s vs %s", ds[i].Input.Name, replayed[i].Input.Name)
		}
		if diff := ds[i].Score - replayed[i].Score; diff > 0.0005 || diff < -0.0005 {
			t.Fatalf("%s 分数不可回放：原 %.6f 回放 %.6f", ds[i].Input.Name, ds[i].Score, replayed[i].Score)
		}
	}
}
