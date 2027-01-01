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
	"path/filepath"
	"reflect"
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

// ---- mutation 补强（2027-01-01，慢道 run 53155503192 score 61.76 后追加；
// 只加断言杀 lived mutant，不改场景表 Then/then_hash）----

func TestPoolModesParseExhaustive(t *testing.T) {
	for _, s := range []string{"off", "none", "OFF", " None ", "off\t"} {
		if m := ParsePoolModes(s); len(m) != 0 || m.Mode(OverviewPoolKaggle) != SourceModeActive ||
			m.Mode(OverviewPoolColab) != SourceModeActive {
			t.Fatalf("ParsePoolModes(%q) 应全 active 空表: %v", s, m)
		}
	}
	if m := ParsePoolModes("offx"); m.Mode(OverviewPoolKaggle) != SourceModeDisabled {
		t.Fatalf("offx 不是回滚口，应走默认: %v", m)
	}
	for _, s := range []string{"", "   "} {
		if m := ParsePoolModes(s); !reflect.DeepEqual(m, DefaultPoolModes()) {
			t.Fatalf("ParsePoolModes(%q) 应为默认表: %v", s, m)
		}
	}
	if m := ParsePoolModes("none,colab:active"); m.Mode(OverviewPoolColab) != SourceModeActive ||
		m.Mode(OverviewPoolKaggle) != SourceModeDisabled {
		t.Fatalf("none 只作整串回滚口，条目内忽略: %v", m)
	}
	m := ParsePoolModes("colab:active")
	if len(m) != 3 || m.Mode(OverviewPoolColab) != SourceModeActive ||
		m.Mode(OverviewPoolKaggle) != SourceModeDisabled || m.Mode(OverviewPoolDevice) != SourceModeDisabled {
		t.Fatalf("合法条目覆盖默认、其余保留默认: %v", m)
	}
	m = ParsePoolModes("COLAB = Cold_Standby , Kaggle:ACTIVE")
	if m.Mode(OverviewPoolColab) != SourceModeColdStandby || m.Mode(OverviewPoolKaggle) != SourceModeActive {
		t.Fatalf("key/mode 大小写与空白不敏感、= 与 : 均认: %v", m)
	}
	for _, s := range []string{"colab-disabled", "colab:disabled:extra", "colab:", ":disabled",
		"colab:bogus", "colab:actives", "junk", "colab"} {
		if got := ParsePoolModes(s); got.Mode(OverviewPoolColab) != SourceModeColdStandby || len(got) != 3 {
			t.Fatalf("非法条目 %q 应忽略不崩: %v", s, got)
		}
	}
	m = ParsePoolModes("transcripts:disabled,colab:active,colab:disabled,")
	if len(m) != 4 || m.Mode("transcripts") != SourceModeDisabled ||
		m.Mode(OverviewPoolColab) != SourceModeDisabled {
		t.Fatalf("新 key 入表、同 key 后者胜、尾逗号忽略: %v", m)
	}
	d1 := DefaultPoolModes()
	d1[OverviewPoolColab] = SourceModeActive
	if DefaultPoolModes().Mode(OverviewPoolColab) != SourceModeColdStandby {
		t.Fatal("DefaultPoolModes 每次须返回新表，改一份不污染默认")
	}
	want := PoolModes{
		OverviewPoolKaggle: SourceModeDisabled,
		OverviewPoolColab:  SourceModeColdStandby,
		OverviewPoolDevice: SourceModeDisabled,
	}
	if !reflect.DeepEqual(DefaultPoolModes(), want) {
		t.Fatalf("默认表精确值不对: %v", DefaultPoolModes())
	}
}

func TestPoolModesModeLookupExhaustive(t *testing.T) {
	var nilModes PoolModes
	for _, key := range []string{OverviewPoolKaggle, OverviewPoolColab, "session_transcripts",
		"provider_status.kaggle", "three_pool.colab", "", "whatever"} {
		if nilModes.Mode(key) != SourceModeActive || !nilModes.active(key) {
			t.Fatalf("nil 表 %q 应 active", key)
		}
	}
	empty := PoolModes{}
	for _, key := range []string{OverviewPoolKaggle, "session_transcripts", "provider_status.colab"} {
		if empty.Mode(key) != SourceModeActive {
			t.Fatalf("空表 %q 应 active", key)
		}
	}
	m := PoolModes{OverviewPoolColab: SourceModeColdStandby, OverviewPoolKaggle: SourceModeDisabled}
	if m.Mode(" COLAB ") != SourceModeColdStandby || m.Mode("Kaggle") != SourceModeDisabled ||
		m.Mode(OverviewPoolLocal) != SourceModeActive || m.active(OverviewPoolColab) ||
		!m.active(OverviewPoolLocal) {
		t.Fatalf("直查大小写/空白与未列出 active: %v", m)
	}
	alias := PoolModes{"transcripts": SourceModeDisabled}
	if alias.Mode("session_transcripts") != SourceModeDisabled ||
		alias.Mode(" Session_Transcripts ") != SourceModeDisabled {
		t.Fatal("transcripts 别名应命中 session_transcripts")
	}
	both := PoolModes{"session_transcripts": SourceModeColdStandby, "transcripts": SourceModeDisabled}
	if both.Mode("session_transcripts") != SourceModeColdStandby {
		t.Fatal("直查优先于别名")
	}
	if m.Mode("provider_status.colab") != SourceModeColdStandby ||
		m.Mode("three_pool.kaggle") != SourceModeDisabled ||
		m.Mode("provider_status.local") != SourceModeActive ||
		m.Mode("provider_statusXcolab") != SourceModeActive ||
		m.Mode("provider_status.") != SourceModeActive ||
		m.Mode("three_pool.") != SourceModeActive {
		t.Fatal("provider_status./three_pool. 前缀剥离口径不对")
	}
	direct := PoolModes{"provider_status.colab": SourceModeActive, OverviewPoolColab: SourceModeColdStandby,
		"three_pool.colab": SourceModeDisabled}
	if direct.Mode("provider_status.colab") != SourceModeActive ||
		direct.Mode("three_pool.colab") != SourceModeDisabled {
		t.Fatal("全 key 直查优先于前缀剥离")
	}
	if alias.Mode("three_pool.session_transcripts") != SourceModeActive ||
		alias.Mode("provider_status.session_transcripts") != SourceModeActive {
		t.Fatal("前缀剥离后只直查，不再走 transcripts 别名")
	}
}

func envBySource(envs []DataSourceEnvelope) map[string]DataSourceEnvelope {
	out := map[string]DataSourceEnvelope{}
	for _, e := range envs {
		out[e.Source] = e
	}
	return out
}

func TestNormalizeDataSourceModesExhaustive(t *testing.T) {
	in := []DataSourceEnvelope{
		{Source: "provider_status.kaggle", Expected: true, Status: DataSourceStatusNoData},
		{Source: "session_transcripts", Expected: true, Status: DataSourceStatusNoData},
	}
	if got := normalizeDataSourceModes(in, nil); !reflect.DeepEqual(got, in) {
		t.Fatalf("nil modes 信封原样: %+v", got)
	}
	if got := normalizeDataSourceModes(nil, DefaultPoolModes()); len(got) != 0 {
		t.Fatalf("空信封清单应仍空: %+v", got)
	}

	got := normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "provider_status.kaggle", Expected: true, Status: DataSourceStatusNoData},
		{Source: "three_pool.kaggle", Expected: true, Status: DataSourceStatusError, Error: "kerr", Detail: "kd"},
		{Source: "provider_status.colab", Expected: true, Status: DataSourceStatusNoData, Error: "cerr", Detail: "cd"},
		{Source: "provider_status", Expected: true, Status: DataSourceStatusNoData},
		{Source: "session_transcripts", Expected: true, Status: DataSourceStatusNoData, Detail: "转录目录不存在: /x"},
		{Source: "backends_probe", Expected: true, Status: DataSourceStatusError, Error: "boom", Detail: "bd"},
		{Source: "device", Expected: true, Status: DataSourceStatusError, Error: "derr"},
	}, DefaultPoolModes())
	by := envBySource(got)
	if len(got) != 5 {
		t.Fatalf("kaggle 两条信封须移除、其余保留: %+v", got)
	}
	if e := by["provider_status.colab"]; e.Mode != string(SourceModeColdStandby) || e.Expected ||
		e.Status != string(SourceModeColdStandby) || e.Error != "" || e.Detail != "cd cerr" {
		t.Fatalf("colab 冷备信封改写不对: %+v", e)
	}
	if e := by["provider_status"]; e.Mode != string(SourceModeColdStandby) || e.Expected ||
		e.Status != string(SourceModeColdStandby) {
		t.Fatalf("聚合源随 colab 冷备: %+v", e)
	}
	if e := by["session_transcripts"]; e.Mode != string(SourceModeDisabled) || e.Expected ||
		e.Status != string(SourceModeDisabled) || e.Detail != "转录目录不存在: /x" {
		t.Fatalf("转录缺失标停用: %+v", e)
	}
	if e := by["backends_probe"]; e.Mode != string(SourceModeActive) || !e.Expected ||
		e.Status != DataSourceStatusError || e.Error != "boom" || e.Detail != "bd" {
		t.Fatalf("active 信封原样: %+v", e)
	}
	if e := by["device"]; e.Mode != string(SourceModeDisabled) || e.Expected ||
		e.Status != string(SourceModeDisabled) || e.Error != "" || e.Detail != "derr" {
		t.Fatalf("device 停用信封改写不对: %+v", e)
	}

	// kaggle 非 disabled 不移除；其它源 disabled 保留。
	got = normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "provider_status.kaggle", Expected: true, Status: DataSourceStatusStale, Error: "e"},
	}, PoolModes{OverviewPoolKaggle: SourceModeColdStandby})
	if len(got) != 1 || got[0].Status != string(SourceModeColdStandby) || got[0].Detail != "e" || got[0].Error != "" {
		t.Fatalf("kaggle 冷备信封保留并改写: %+v", got)
	}
	got = normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "provider_status.kaggle", Expected: true, Status: DataSourceStatusError, Error: "e"},
		{Source: "provider_status.colab", Expected: true, Status: DataSourceStatusError, Error: "ce"},
	}, PoolModes{OverviewPoolKaggle: SourceModeActive, OverviewPoolColab: SourceModeDisabled})
	by = envBySource(got)
	if len(got) != 2 || by["provider_status.kaggle"].Status != DataSourceStatusError ||
		!by["provider_status.kaggle"].Expected ||
		by["provider_status.colab"].Status != string(SourceModeDisabled) {
		t.Fatalf("kaggle active 保留、colab disabled 保留: %+v", got)
	}

	// provider_status 聚合：两期望池全非 active 才随 colab，任一 active 原样。
	agg := func(modes PoolModes, status, errText string) DataSourceEnvelope {
		out := normalizeDataSourceModes([]DataSourceEnvelope{
			{Source: "provider_status", Expected: true, Status: status, Error: errText},
		}, modes)
		return out[0]
	}
	if e := agg(PoolModes{OverviewPoolColab: SourceModeDisabled, OverviewPoolKaggle: SourceModeColdStandby},
		DataSourceStatusNoData, ""); e.Mode != string(SourceModeDisabled) || e.Status != string(SourceModeDisabled) || e.Expected {
		t.Fatalf("聚合随 colab disabled: %+v", e)
	}
	for _, modes := range []PoolModes{
		{OverviewPoolColab: SourceModeColdStandby, OverviewPoolKaggle: SourceModeActive},
		{OverviewPoolColab: SourceModeActive, OverviewPoolKaggle: SourceModeDisabled},
		{OverviewPoolColab: SourceModeActive, OverviewPoolKaggle: SourceModeActive},
		{},
	} {
		if e := agg(modes, DataSourceStatusNoData, ""); e.Mode != string(SourceModeActive) ||
			e.Status != DataSourceStatusNoData || !e.Expected {
			t.Fatalf("任一期望池 active 聚合原样 %v: %+v", modes, e)
		}
	}
	if e := agg(DefaultPoolModes(), DataSourceStatusOK, "keep"); e.Mode != string(SourceModeColdStandby) ||
		e.Expected || e.Status != DataSourceStatusOK || e.Error != "keep" {
		t.Fatalf("冷备但 ok 的聚合信封只改 mode/expected: %+v", e)
	}

	// session_transcripts：观测到/显式 active 不标停用，显式冷备/停用按配置。
	tr := func(modes PoolModes, observed bool, status string) DataSourceEnvelope {
		out := normalizeDataSourceModes([]DataSourceEnvelope{
			{Source: "session_transcripts", Expected: true, Observed: observed, Status: status, Error: "te", Detail: "td"},
		}, modes)
		return out[0]
	}
	if e := tr(DefaultPoolModes(), true, DataSourceStatusNoData); e.Mode != string(SourceModeActive) ||
		e.Status != DataSourceStatusNoData || !e.Expected || e.Error != "te" {
		t.Fatalf("转录已观测不标停用: %+v", e)
	}
	for _, modes := range []PoolModes{{"transcripts": SourceModeActive}, {"session_transcripts": SourceModeActive}} {
		if e := tr(modes, false, DataSourceStatusNoData); e.Mode != string(SourceModeActive) ||
			e.Status != DataSourceStatusNoData || !e.Expected {
			t.Fatalf("转录显式 active 缺失仍 no_data 显形 %v: %+v", modes, e)
		}
	}
	if e := tr(PoolModes{"transcripts": SourceModeColdStandby}, false, DataSourceStatusError); e.Mode != string(SourceModeColdStandby) ||
		e.Status != string(SourceModeColdStandby) || e.Expected || e.Error != "" || e.Detail != "td te" {
		t.Fatalf("转录显式冷备: %+v", e)
	}
	if e := tr(PoolModes{"session_transcripts": SourceModeDisabled}, false, DataSourceStatusNoData); e.Status != string(SourceModeDisabled) || e.Expected {
		t.Fatalf("转录显式停用: %+v", e)
	}
	if e := tr(PoolModes{}, false, DataSourceStatusNoData); e.Status != string(SourceModeDisabled) || e.Expected {
		t.Fatalf("转录未配置缺失标停用: %+v", e)
	}
	other := normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "foo", Expected: true, Status: DataSourceStatusNoData},
	}, PoolModes{})
	if other[0].Mode != string(SourceModeActive) || other[0].Status != DataSourceStatusNoData || !other[0].Expected {
		t.Fatalf("非转录源未观测不标停用: %+v", other[0])
	}

	// Detail 合并：已含 Error 不重复、空 Detail 只留 Error、空 Error 不动 Detail、ok 不动。
	cold := PoolModes{OverviewPoolColab: SourceModeColdStandby}
	merge := func(status, errText, detail string) DataSourceEnvelope {
		out := normalizeDataSourceModes([]DataSourceEnvelope{
			{Source: "provider_status.colab", Expected: true, Status: status, Error: errText, Detail: detail},
		}, cold)
		return out[0]
	}
	if e := merge(DataSourceStatusError, "cerr", "prefix cerr suffix"); e.Detail != "prefix cerr suffix" || e.Error != "" {
		t.Fatalf("Detail 已含 Error 不重复拼: %+v", e)
	}
	if e := merge(DataSourceStatusError, "cerr", ""); e.Detail != "cerr" {
		t.Fatalf("空 Detail 只留 Error: %+v", e)
	}
	if e := merge(DataSourceStatusStale, "", "only"); e.Detail != "only" || e.Status != string(SourceModeColdStandby) {
		t.Fatalf("空 Error 不动 Detail: %+v", e)
	}
	if e := merge(DataSourceStatusOK, "keep", "d"); e.Status != DataSourceStatusOK || e.Error != "keep" ||
		e.Detail != "d" || e.Expected || e.Mode != string(SourceModeColdStandby) {
		t.Fatalf("非 active 但 ok 只改 mode/expected: %+v", e)
	}
}

func TestApplyPoolModesExhaustive(t *testing.T) {
	applyPoolModes(nil, DefaultPoolModes()) // nil 总览不崩
	ov := &OverviewSummary{Online: 9, Pools: []OverviewPool{{Pool: OverviewPoolKaggle, Online: 3}}}
	applyPoolModes(ov, nil)
	if ov.Online != 9 || len(ov.Pools) != 1 || ov.Pools[0].Mode != "" {
		t.Fatalf("nil modes 总览原样: %+v", ov)
	}

	ov = &OverviewSummary{
		Online: 999, Offline: 999, Total: 999, Active: 999, MaxJobs: 999, Sessions: 999, MaxSessions: 999,
		Incomplete: true, IncompletePools: []string{"junk"},
		DataSourceMissingPools: []string{"junk"}, DataSourceStalePools: []string{"junk"},
		SessionsStatus: DataSourceStatusError, SessionsError: "preset",
		SupplyStatus: DataSourceStatusError, SupplyError: "preset-supply",
		DataSources: []DataSourceEnvelope{
			{Source: "provider_status.kaggle", Expected: true, Status: DataSourceStatusNoData},
			{Source: "backends_probe", Expected: true, Status: DataSourceStatusOK},
		},
		Pools: []OverviewPool{
			{Pool: OverviewPoolLocal, Online: 2, Offline: 1, Total: 3, Active: 5, MaxJobs: 7,
				Sessions: 11, MaxSessions: 13, MaxSessionsUnknown: true, DataSourceMissing: true,
				Incomplete: true, SessionsStatus: DataSourceStatusStale, SessionsError: "local-stale",
				SupplyStatus: DataSourceStatusStale},
			{Pool: "actions", Online: 3, Offline: 2, Total: 5, Active: 6, MaxJobs: 8,
				Sessions: 12, MaxSessions: 14, DataSourceStale: true, Incomplete: true,
				SessionsStatus: DataSourceStatusError, SessionsError: "act-err", SupplyStatus: DataSourceStatusOK},
			{Pool: OverviewPoolColab, Label: "orig", Online: 0, Offline: 100, Total: 100, Active: 100,
				MaxJobs: 100, Sessions: 100, MaxSessions: 100, Incomplete: true, IncompleteNote: "n",
				DataSourceMissing: true, DataSourceStale: true, SessionsStatus: DataSourceStatusError,
				SessionsError: "ce", SupplyStatus: DataSourceStatusError, SupplyError: "se"},
			{Pool: OverviewPoolKaggle, Online: 100, Total: 100},
			{Pool: OverviewPoolDevice, Label: "设备orig", Online: 4, Total: 4, Incomplete: true,
				SessionsStatus: DataSourceStatusError, SessionsError: "de",
				SupplyStatus: DataSourceStatusError, SupplyError: "dse"},
		},
	}
	applyPoolModes(ov, DefaultPoolModes())
	var order []string
	for _, p := range ov.Pools {
		order = append(order, p.Pool)
	}
	if !reflect.DeepEqual(order, []string{OverviewPoolLocal, "actions", OverviewPoolColab, OverviewPoolDevice}) {
		t.Fatalf("kaggle disabled 出池、其余顺序保留: %v", order)
	}
	if ov.Online != 5 || ov.Offline != 3 || ov.Total != 8 || ov.Active != 11 || ov.MaxJobs != 15 ||
		ov.Sessions != 23 || ov.MaxSessions != 27 {
		t.Fatalf("总计只计 active 且逐字段精确求和: %+v", ov)
	}
	if !ov.MaxSessionsUnknown || !ov.DataSourceMissing || !ov.DataSourceStale || !ov.Incomplete ||
		!reflect.DeepEqual(ov.DataSourceMissingPools, []string{OverviewPoolLocal}) ||
		!reflect.DeepEqual(ov.DataSourceStalePools, []string{"actions"}) ||
		!reflect.DeepEqual(ov.IncompletePools, []string{OverviewPoolLocal, "actions"}) {
		t.Fatalf("总览标记只来自 active 池: %+v", ov)
	}
	if ov.SessionsStatus != DataSourceStatusError || ov.SessionsError != "act-err" {
		t.Fatalf("会话最差状态 error 胜 stale: %s %q", ov.SessionsStatus, ov.SessionsError)
	}
	if ov.SupplyStatus != DataSourceStatusStale || ov.SupplyError != "preset-supply" {
		t.Fatalf("供给最差 stale 胜 ok、SupplyError 不被最差覆盖: %s %q", ov.SupplyStatus, ov.SupplyError)
	}
	colab := poolByKey(ov, OverviewPoolColab)
	if colab.Mode != string(SourceModeColdStandby) || colab.Label != "脚本运行" || colab.Incomplete ||
		colab.IncompleteNote != "" || colab.DataSourceMissing || colab.DataSourceStale ||
		colab.SupplyStatus != string(SourceModeColdStandby) || colab.SupplyError != "" ||
		colab.SessionsStatus != string(SourceModeColdStandby) || colab.SessionsError != "ce" {
		t.Fatalf("colab 冷备字段清零口径不对: %+v", colab)
	}
	dev := poolByKey(ov, OverviewPoolDevice)
	if dev.Mode != string(SourceModeDisabled) || dev.Label != "设备orig" || dev.Incomplete ||
		dev.SessionsStatus != string(SourceModeDisabled) || dev.SessionsError != "de" ||
		dev.SupplyStatus != string(SourceModeDisabled) || dev.SupplyError != "" {
		t.Fatalf("device 停用字段口径不对: %+v", dev)
	}
	if len(ov.DataSources) != 1 || ov.DataSources[0].Source != "backends_probe" ||
		ov.DataSources[0].Mode != string(SourceModeActive) {
		t.Fatalf("apply 同步规范信封: %+v", ov.DataSources)
	}
	if p := poolByKey(ov, OverviewPoolLocal); p.Mode != string(SourceModeActive) || !p.Incomplete ||
		p.SessionsStatus != DataSourceStatusStale || p.SupplyStatus != DataSourceStatusStale {
		t.Fatalf("active 池字段原样: %+v", p)
	}
}

func TestApplyPoolModesSeverityAndSupply(t *testing.T) {
	mk := func(supplyStatus, supplyErr string, pools ...OverviewPool) *OverviewSummary {
		ov := &OverviewSummary{SupplyStatus: supplyStatus, SupplyError: supplyErr, Pools: pools}
		applyPoolModes(ov, PoolModes{})
		return ov
	}
	pool := func(key, sess, sessErr, supply string) OverviewPool {
		return OverviewPool{Pool: key, SessionsStatus: sess, SessionsError: sessErr, SupplyStatus: supply}
	}
	// 同级不覆盖（边界 > 不是 >=）：先到 error 的文案保留。
	ov := mk(DataSourceStatusOK, "",
		pool(OverviewPoolLocal, DataSourceStatusError, "first", DataSourceStatusError),
		pool("actions", DataSourceStatusError, "second", DataSourceStatusStale))
	if ov.SessionsStatus != DataSourceStatusError || ov.SessionsError != "first" ||
		ov.SupplyStatus != DataSourceStatusError {
		t.Fatalf("同级最差不覆盖、supply error 胜 stale: %+v", ov)
	}
	ov = mk(DataSourceStatusOK, "",
		pool(OverviewPoolLocal, DataSourceStatusStale, "stale-err", DataSourceStatusStale),
		pool("actions", DataSourceStatusNoData, "nodata-err", DataSourceStatusError))
	if ov.SessionsStatus != DataSourceStatusNoData || ov.SessionsError != "nodata-err" ||
		ov.SupplyStatus != DataSourceStatusError {
		t.Fatalf("no_data 胜 stale、supply 后到 error 胜 stale: %+v", ov)
	}
	ov = mk(DataSourceStatusOK, "",
		pool(OverviewPoolLocal, DataSourceStatusNoData, "nodata-err", DataSourceStatusOK),
		pool("actions", DataSourceStatusStale, "stale-err", DataSourceStatusOK))
	if ov.SessionsStatus != DataSourceStatusNoData || ov.SessionsError != "nodata-err" ||
		ov.SupplyStatus != DataSourceStatusOK {
		t.Fatalf("stale 不覆盖已选 no_data、全 ok supply 保持 ok: %+v", ov)
	}
	ov = mk(DataSourceStatusOK, "",
		pool(OverviewPoolLocal, DataSourceStatusOK, "", DataSourceStatusOK),
		pool("actions", DataSourceStatusStale, "stale-err", DataSourceStatusStale))
	if ov.SessionsStatus != DataSourceStatusStale || ov.SessionsError != "stale-err" ||
		ov.SupplyStatus != DataSourceStatusStale {
		t.Fatalf("stale 胜 ok: %+v", ov)
	}
	// 无 active 供给最差时：预置 error+文案清掉；error 无文案/stale 保留。
	ov = mk(DataSourceStatusError, "x", pool(OverviewPoolLocal, DataSourceStatusOK, "", DataSourceStatusOK))
	if ov.SupplyStatus != DataSourceStatusOK || ov.SupplyError != "" {
		t.Fatalf("active 池 supply ok 时预置 error 应清: %+v", ov)
	}
	ov = mk(DataSourceStatusError, "", pool(OverviewPoolLocal, DataSourceStatusOK, "", DataSourceStatusOK))
	if ov.SupplyStatus != DataSourceStatusError || ov.SupplyError != "" {
		t.Fatalf("预置 error 无文案保留: %+v", ov)
	}
	ov = mk(DataSourceStatusStale, "x", pool(OverviewPoolLocal, DataSourceStatusOK, "", DataSourceStatusOK))
	if ov.SupplyStatus != DataSourceStatusStale || ov.SupplyError != "x" {
		t.Fatalf("预置 stale 保留: %+v", ov)
	}
	ov = &OverviewSummary{SupplyStatus: DataSourceStatusError, SupplyError: "x",
		Pools: []OverviewPool{{Pool: OverviewPoolColab, SessionsStatus: DataSourceStatusError},
			{Pool: OverviewPoolDevice, SessionsStatus: DataSourceStatusError}}}
	applyPoolModes(ov, DefaultPoolModes())
	if ov.SupplyStatus != DataSourceStatusOK || ov.SupplyError != "" || ov.Total != 0 ||
		ov.SessionsStatus != DataSourceStatusOK || ov.Incomplete || ov.DataSourceMissing || ov.DataSourceStale {
		t.Fatalf("全非 active 时总览清零不报 error: %+v", ov)
	}
	ov = mk(DataSourceStatusOK, "")
	if ov.SupplyStatus != DataSourceStatusOK || ov.SessionsStatus != DataSourceStatusOK || len(ov.Pools) != 0 {
		t.Fatalf("空池总览 ok: %+v", ov)
	}
}

func TestApplyPoolModesColdOnlineBoundary(t *testing.T) {
	for _, tc := range []struct {
		online     int
		wantStatus string
		wantErr    string
	}{
		{0, string(SourceModeColdStandby), "ce"},
		{1, DataSourceStatusOK, ""},
		{2, DataSourceStatusOK, ""},
	} {
		ov := &OverviewSummary{Pools: []OverviewPool{
			{Pool: OverviewPoolColab, Online: tc.online, SessionsStatus: DataSourceStatusError, SessionsError: "ce"},
		}}
		applyPoolModes(ov, DefaultPoolModes())
		if p := ov.Pools[0]; p.SessionsStatus != tc.wantStatus || p.SessionsError != tc.wantErr ||
			p.Label != "脚本运行" {
			t.Fatalf("冷备 online=%d 应 %s/%q: %+v", tc.online, tc.wantStatus, tc.wantErr, p)
		}
	}
	// disabled 即使 online>0 也不回 ok；colab disabled 不改标签；非 colab 冷备不改标签。
	ov := &OverviewSummary{Pools: []OverviewPool{
		{Pool: OverviewPoolDevice, Label: "设备", Online: 5, SessionsStatus: DataSourceStatusError, SessionsError: "de"},
		{Pool: OverviewPoolColab, Label: "Colab", Online: 5, SessionsStatus: DataSourceStatusError, SessionsError: "ce"},
		{Pool: OverviewPoolLocal, Label: "本机", Online: 1, SessionsStatus: DataSourceStatusError, SessionsError: "le"},
	}}
	applyPoolModes(ov, PoolModes{OverviewPoolDevice: SourceModeDisabled,
		OverviewPoolColab: SourceModeDisabled, OverviewPoolLocal: SourceModeColdStandby})
	if p := poolByKey(ov, OverviewPoolDevice); p.SessionsStatus != string(SourceModeDisabled) || p.SessionsError != "de" {
		t.Fatalf("disabled online>0 不回 ok: %+v", p)
	}
	if p := poolByKey(ov, OverviewPoolColab); p.SessionsStatus != string(SourceModeDisabled) || p.Label != "Colab" {
		t.Fatalf("colab disabled 不改脚本运行标签: %+v", p)
	}
	if p := poolByKey(ov, OverviewPoolLocal); p.SessionsStatus != DataSourceStatusOK || p.SessionsError != "" || p.Label != "本机" {
		t.Fatalf("非 colab 冷备 online>0 回 ok 且标签不变: %+v", p)
	}
	// kaggle 冷备保留不计总计、active 计总计。
	ov = &OverviewSummary{Pools: []OverviewPool{{Pool: OverviewPoolKaggle, Online: 3, Total: 3}}}
	applyPoolModes(ov, PoolModes{OverviewPoolKaggle: SourceModeColdStandby})
	if len(ov.Pools) != 1 || ov.Total != 0 || ov.Pools[0].Mode != string(SourceModeColdStandby) {
		t.Fatalf("kaggle 冷备保留不计总计: %+v", ov)
	}
	ov = &OverviewSummary{Pools: []OverviewPool{{Pool: OverviewPoolKaggle, Online: 3, Total: 3,
		SessionsStatus: DataSourceStatusOK, SupplyStatus: DataSourceStatusOK}}}
	applyPoolModes(ov, PoolModes{OverviewPoolKaggle: SourceModeActive})
	if len(ov.Pools) != 1 || ov.Total != 3 || ov.Online != 3 {
		t.Fatalf("kaggle active 计总计: %+v", ov)
	}
}

func TestStatusSeverityExact(t *testing.T) {
	want := map[string]int{
		DataSourceStatusError: 3, DataSourceStatusNoData: 2, DataSourceStatusStale: 1,
		DataSourceStatusOK: 0, "": 0, string(SourceModeColdStandby): 0,
		string(SourceModeDisabled): 0, "bogus": 0,
	}
	for status, sev := range want {
		if got := statusSeverity(status); got != sev {
			t.Fatalf("statusSeverity(%q)=%d want %d", status, got, sev)
		}
	}
}

func TestBuildDataSourcesPoolModes(t *testing.T) {
	build := func(modes PoolModes) map[string]DataSourceEnvelope {
		c := &Collector{cfg: Config{PoolModes: modes}}
		return envBySource(c.buildDataSources(&Snapshot{}, nil, nil, nil, nil, 0, 100000, nil))
	}
	by := build(nil)
	if e := by["provider_status"]; e.Status != DataSourceStatusNoData || e.Mode != "" || !e.Expected ||
		!strings.Contains(e.Detail, "missing=colab,kaggle") {
		t.Fatalf("nil modes 两期望池都查: %+v", e)
	}
	for _, src := range []string{"provider_status.colab", "provider_status.kaggle"} {
		if e, ok := by[src]; !ok || e.Status != DataSourceStatusNoData || e.Mode != "" {
			t.Fatalf("nil modes 应有 %s 条目: %+v", src, by[src])
		}
	}
	if e := by["session_transcripts"]; e.Status != DataSourceStatusNoData || e.Mode != "" {
		t.Fatalf("nil modes 转录 no_data 原样: %+v", e)
	}

	by = build(DefaultPoolModes())
	if e := by["provider_status"]; e.Status != string(SourceModeColdStandby) ||
		e.Mode != string(SourceModeColdStandby) || e.Expected {
		t.Fatalf("默认 mode 聚合冷备: %+v", e)
	}
	if _, ok := by["provider_status.colab"]; ok {
		t.Fatal("colab 冷备不应生成期望池条目")
	}
	if _, ok := by["provider_status.kaggle"]; ok {
		t.Fatal("kaggle 停用不应生成期望池条目")
	}
	if e := by["session_transcripts"]; e.Status != string(SourceModeDisabled) || e.Expected {
		t.Fatalf("默认 mode 转录缺失标停用: %+v", e)
	}

	by = build(PoolModes{OverviewPoolColab: SourceModeActive, OverviewPoolKaggle: SourceModeDisabled})
	if e := by["provider_status"]; e.Status != DataSourceStatusNoData || e.Mode != string(SourceModeActive) ||
		!e.Expected || !strings.Contains(e.Detail, "missing=colab") ||
		strings.Contains(e.Detail, "missing=colab,kaggle") {
		t.Fatalf("仅 colab active 时只查 colab: %+v", e)
	}
	if e, ok := by["provider_status.colab"]; !ok || e.Status != DataSourceStatusNoData ||
		e.Mode != string(SourceModeActive) || !e.Expected {
		t.Fatalf("colab active 条目: %+v", by["provider_status.colab"])
	}
	if _, ok := by["provider_status.kaggle"]; ok {
		t.Fatal("kaggle disabled 不应有条目")
	}

	by = build(PoolModes{OverviewPoolColab: SourceModeColdStandby, OverviewPoolKaggle: SourceModeActive})
	if e := by["provider_status"]; e.Status != DataSourceStatusNoData || e.Mode != string(SourceModeActive) ||
		!strings.Contains(e.Detail, "missing=kaggle") {
		t.Fatalf("仅 kaggle active 时只查 kaggle: %+v", e)
	}
	if e, ok := by["provider_status.kaggle"]; !ok || e.Status != DataSourceStatusNoData ||
		e.Mode != string(SourceModeActive) {
		t.Fatalf("kaggle active 条目: %+v", by["provider_status.kaggle"])
	}
	if _, ok := by["provider_status.colab"]; ok {
		t.Fatal("colab 冷备不应有条目")
	}

	by = build(PoolModes{OverviewPoolColab: SourceModeActive, OverviewPoolKaggle: SourceModeActive})
	if e := by["provider_status"]; e.Status != DataSourceStatusNoData ||
		!strings.Contains(e.Detail, "missing=colab,kaggle") {
		t.Fatalf("两池 active 都查: %+v", e)
	}
}

func TestSnapshotPoolModesProviderCheck(t *testing.T) {
	snap := func(modes PoolModes) *OverviewSummary {
		rt := loadRouter(t, "")
		c := New(rt, Config{PoolModes: modes,
			BridgeDBPath:      filepath.Join(t.TempDir(), "none.db"),
			ProviderStatusDir: t.TempDir()})
		return c.Snapshot().Overview
	}
	ov := snap(nil)
	if p := poolByKey(ov, OverviewPoolColab); p == nil || !p.DataSourceMissing ||
		p.SessionsStatus != DataSourceStatusNoData || p.Mode != "" {
		t.Fatalf("nil modes colab 查缺源: %+v", p)
	}
	if p := poolByKey(ov, OverviewPoolKaggle); p == nil || !p.DataSourceMissing ||
		p.SessionsStatus != DataSourceStatusNoData {
		t.Fatalf("nil modes kaggle 查缺源: %+v", p)
	}
	ov = snap(PoolModes{OverviewPoolColab: SourceModeActive, OverviewPoolKaggle: SourceModeDisabled})
	if p := poolByKey(ov, OverviewPoolColab); p == nil || !p.DataSourceMissing ||
		p.SessionsStatus != DataSourceStatusNoData || p.Mode != string(SourceModeActive) {
		t.Fatalf("colab active 查缺源: %+v", p)
	}
	if poolByKey(ov, OverviewPoolKaggle) != nil {
		t.Fatal("kaggle disabled 不出池")
	}
	ov = snap(PoolModes{OverviewPoolColab: SourceModeDisabled, OverviewPoolKaggle: SourceModeActive})
	if p := poolByKey(ov, OverviewPoolColab); p == nil || p.DataSourceMissing ||
		p.SessionsStatus != string(SourceModeDisabled) || p.SessionsError != "" {
		t.Fatalf("colab disabled 不查缺源: %+v", p)
	}
	if p := poolByKey(ov, OverviewPoolKaggle); p == nil || !p.DataSourceMissing ||
		p.SessionsStatus != DataSourceStatusNoData {
		t.Fatalf("kaggle active 查缺源: %+v", p)
	}
	ov = snap(PoolModes{OverviewPoolColab: SourceModeColdStandby, OverviewPoolKaggle: SourceModeColdStandby})
	for _, key := range []string{OverviewPoolColab, OverviewPoolKaggle} {
		if p := poolByKey(ov, key); p == nil || p.DataSourceMissing ||
			p.SessionsStatus != string(SourceModeColdStandby) || p.SessionsError != "" {
			t.Fatalf("%s 冷备不查缺源: %+v", key, p)
		}
	}
	ov = snap(DefaultPoolModes())
	if p := poolByKey(ov, OverviewPoolColab); p == nil ||
		p.SessionsStatus != string(SourceModeColdStandby) || p.SessionsError != "" || p.Label != "脚本运行" {
		t.Fatalf("默认 colab 冷备: %+v", p)
	}
	if poolByKey(ov, OverviewPoolKaggle) != nil {
		t.Fatal("默认 kaggle 不出池")
	}
	if p := poolByKey(ov, OverviewPoolDevice); p == nil ||
		p.SessionsStatus != string(SourceModeDisabled) {
		t.Fatalf("默认 device 停用: %+v", p)
	}
}
