package dash

// 场景表八类（then_hash 锚整表，见报告 dash-overview-clean-20270101.md）：
// S1 happy 默认 mode：local ok 计总计，colab 冷备保留 0/9，device 停用，
//    kaggle 无池无信封，总览 ok。
// S2 boundary colab 冷备 online>0 自动回 ok；空配置=默认；off=全 active；
//    非法值忽略不崩。
// S3 error active 整池探活失败仍 Error，总览 error。
// S4 wiring cmd -pool-modes/env + compose/spec 同 env + 转录挂载对齐。
// S5 regression PoolModes=nil 四池旧口径不变。
// S6 behavior 截图可指认：脚本运行·冷备 / 设备·停用徽标，无 Kaggle chip，
//    badSources 只计 active（page.html 静态断言，snapshot 口径）。
// S7 lifecycle 四问：注册=单一 mode 配置；移除=运营改 mode（kaggle 移除/
//    colab ensure 关/device 停用/转录缺失）；呈现=无池或灰标不计聚合；
//    恢复=改回 active 重部署。
// S8 presentation 预期无数据禁 Error/NoData；每源呈现 ∈
//    {ok,cold_standby,disabled} 或 active 真故障；stale 不误标 NoData。

import (
	"os"
	"strings"
	"testing"
)

func poolByKey(ov *OverviewSummary, key string) *OverviewPool {
	for i := range ov.Pools {
		if ov.Pools[i].Pool == key {
			return &ov.Pools[i]
		}
	}
	return nil
}

func TestPoolModesDefaultOverviewClean(t *testing.T) {
	modes := DefaultPoolModes()
	if modes.Mode(OverviewPoolKaggle) != SourceModeDisabled ||
		modes.Mode(OverviewPoolColab) != SourceModeColdStandby ||
		modes.Mode(OverviewPoolDevice) != SourceModeDisabled ||
		modes.Mode(OverviewPoolLocal) != SourceModeActive {
		t.Fatalf("默认 mode 不对: %v", modes)
	}
	backends := []Backend{
		{Name: "local", Local: true, OK: true, Sessions: 1, SessionsObserved: true, MaxSessions: 4},
		{Name: "colab-a", RuntimeKind: "colab", URL: "http://127.0.0.1:19002", OK: false},
		{Name: "kaggle-a", RuntimeKind: "kaggle", URL: "http://127.0.0.1:19018", OK: false},
		{Name: "dev-a", URL: "http://127.0.0.1:19030", OK: false},
	}
	ov := aggregateOverviewWith(backends, overviewSources{
		PoolModes: modes, CheckColabProviderSource: true, CheckKaggleProviderSource: true, Now: 1000,
	})
	if poolByKey(ov, OverviewPoolKaggle) != nil {
		t.Fatalf("kaggle 已移除不得出池: %+v", ov.Pools)
	}
	colab := poolByKey(ov, OverviewPoolColab)
	if colab == nil || colab.Mode != string(SourceModeColdStandby) ||
		colab.SessionsStatus != string(SourceModeColdStandby) || colab.Total != 1 ||
		!strings.Contains(colab.Label, "脚本运行") || colab.Incomplete {
		t.Fatalf("colab 冷备不对: %+v", colab)
	}
	dev := poolByKey(ov, OverviewPoolDevice)
	if dev == nil || dev.Mode != string(SourceModeDisabled) ||
		dev.SessionsStatus != string(SourceModeDisabled) || dev.Incomplete {
		t.Fatalf("device 停用不对: %+v", dev)
	}
	if ov.SessionsStatus != DataSourceStatusOK || ov.Incomplete || ov.Total != 1 || ov.Online != 1 {
		t.Fatalf("聚合只计 active 且总览 ok: %+v", ov)
	}
}

func TestPoolModesBoundaryAndParse(t *testing.T) {
	if ParsePoolModes("").Mode(OverviewPoolColab) != SourceModeColdStandby {
		t.Fatal("空配置应为默认 mode")
	}
	if ParsePoolModes("off").Mode(OverviewPoolKaggle) != SourceModeActive {
		t.Fatal("off 应全 active")
	}
	m := ParsePoolModes("colab:bogus, kaggle=active, junk")
	if m.Mode(OverviewPoolColab) != SourceModeColdStandby || m.Mode(OverviewPoolKaggle) != SourceModeActive {
		t.Fatalf("非法值忽略、合法覆盖: %v", m)
	}
	ov := aggregateOverviewWith([]Backend{
		{Name: "local", Local: true, OK: true, SessionsObserved: true},
		{Name: "colab-a", RuntimeKind: "colab", URL: "http://127.0.0.1:19002", OK: true, SessionsObserved: true},
	}, overviewSources{PoolModes: DefaultPoolModes(), Now: 1000})
	if c := poolByKey(ov, OverviewPoolColab); c == nil || c.SessionsStatus != DataSourceStatusOK {
		t.Fatalf("冷备 online>0 自动回 ok: %+v", c)
	}
}

func TestPoolModesActiveFailureStillError(t *testing.T) {
	ov := aggregateOverviewWith([]Backend{
		{Name: "local", Local: true, OK: false},
	}, overviewSources{PoolModes: DefaultPoolModes(), Now: 1000})
	if ov.SessionsStatus != DataSourceStatusError {
		t.Fatalf("active 真故障仍 Error: %+v", ov)
	}
	envs := normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "backends_probe", Expected: true, Status: DataSourceStatusError, Error: "boom"},
	}, DefaultPoolModes())
	if envs[0].Status != DataSourceStatusError || !envs[0].Expected || envs[0].Mode != string(SourceModeActive) {
		t.Fatalf("active error 信封不得吞: %+v", envs[0])
	}
}

func TestPoolModesEnvelopePresentation(t *testing.T) {
	envs := normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "provider_status.kaggle", Expected: true, Status: DataSourceStatusNoData},
		{Source: "provider_status.colab", Expected: true, Status: DataSourceStatusNoData},
		{Source: "session_transcripts", Expected: true, Status: DataSourceStatusNoData, Detail: "转录目录不存在: /x"},
		{Source: "provider_status", Expected: true, Status: DataSourceStatusNoData},
	}, DefaultPoolModes())
	by := map[string]DataSourceEnvelope{}
	for _, e := range envs {
		by[e.Source] = e
		if e.Status == DataSourceStatusError || e.Status == DataSourceStatusNoData {
			t.Fatalf("预期无数据禁 Error/NoData: %+v", e)
		}
	}
	if _, ok := by["provider_status.kaggle"]; ok {
		t.Fatal("kaggle 信封须移除")
	}
	if by["provider_status.colab"].Status != string(SourceModeColdStandby) || by["provider_status.colab"].Expected {
		t.Fatalf("colab 信封冷备: %+v", by["provider_status.colab"])
	}
	if by["session_transcripts"].Status != string(SourceModeDisabled) || by["session_transcripts"].Expected {
		t.Fatalf("转录缺失标停用: %+v", by["session_transcripts"])
	}
}

func TestPoolModesNilRegression(t *testing.T) {
	ov := aggregateOverview([]Backend{
		{Name: "kaggle-a", RuntimeKind: "kaggle", URL: "http://127.0.0.1:19018", OK: true, SessionsObserved: true},
	})
	if poolByKey(ov, OverviewPoolKaggle) == nil || len(ov.Pools) != 4 {
		t.Fatalf("无 mode 旧四池口径不变: %+v", ov.Pools)
	}
}

func TestPoolModesWiringStatic(t *testing.T) {
	read := func(p string) string {
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read %s: %v", p, err)
		}
		return string(b)
	}
	page := read("page.html")
	for _, want := range []string{"冷备", "停用", "mode"} {
		if !strings.Contains(page, want) {
			t.Fatalf("page.html 缺 %q 渲染", want)
		}
	}
	if !strings.Contains(page, "s.mode") && !strings.Contains(page, ".mode!==") {
		t.Fatal("badSources 须按 mode 只计 active")
	}
	cmd := read("../../cmd/bridge/dash.go")
	if !strings.Contains(cmd, "pool-modes") || !strings.Contains(cmd, "BRIDGE_DASH_POOL_MODES") {
		t.Fatal("cmd 须 -pool-modes/env 单一配置")
	}
	for _, p := range []string{"../../deploy/docker/compose.control.yml", "../../deploy/docker/containers.spec.json"} {
		s := read(p)
		if !strings.Contains(s, "BRIDGE_DASH_POOL_MODES") || !strings.Contains(s, "CODEG_ACP_TRANSCRIPTS") {
			t.Fatalf("%s 须 pool modes env + 转录 env/挂载", p)
		}
	}
}
