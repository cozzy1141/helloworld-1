package dash

// dash-overview-fix2 红测（2027-01-02，change_kind=ui，必需 单元/快照/E2E/回归）。
// then_hash=ba2bc0b65fe498e7eae89c7c4a535f2770e18194e262d59b13b8bb4b08c987ab
// S1 happy / S2 boundary / S3 error / S4 wiring / S5 regression /
// S6 behavior(截图可指认物文本断言) / S7 lifecycle / S8 presentation。
// E2E 面以 Page 文本断言判（Playwright 等价锚点），截图为辅不单独 PASS。

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func fix2BadSources(envs []DataSourceEnvelope) int {
	n := 0
	for _, e := range envs {
		if e.Expected && e.Status != DataSourceStatusOK &&
			(e.Mode == "" || e.Mode == string(SourceModeActive)) {
			n++
		}
	}
	return n
}

// S6/S8/S5: 顶部红条 hidden 生效、四格实义标签、recon 停用灰字。
func TestFix2PagePresentation(t *testing.T) {
	compact := strings.ReplaceAll(Page, " ", "")
	if !strings.Contains(compact, "[hidden]{display:none!important}") {
		t.Fatal("page.html 缺全局 [hidden]{display:none!important}，notice/fact hidden 被 display 覆盖恒显")
	}
	for _, want := range []string{"执行端内存", "执行端负载", "台在线画像均值"} {
		if !strings.Contains(Page, want) {
			t.Fatalf("page.html 四格缺实义口径 %q", want)
		}
	}
	for _, bad := range []string{"主机内存", "主机负载"} {
		if strings.Contains(Page, bad) {
			t.Fatalf("page.html 仍有误导标签 %q（实为执行端画像均值）", bad)
		}
	}
	if !strings.Contains(Page, "src.status==='disabled'") {
		t.Fatal("recon 渲染未把 disabled 源作中性停用（灰字），仍会红字 No Data")
	}
	if strings.Contains(strings.ToLower(Page), "kaggle") {
		t.Fatal("page.html 出现 kaggle 字样")
	}
}

// S1/S2/S4/S7/S8: 非池源默认 mode、旧配置容忍忽略。
func TestFix2DefaultModesNonPoolSources(t *testing.T) {
	m := DefaultPoolModes()
	if _, ok := m["kaggle"]; ok {
		t.Fatal("DefaultPoolModes 仍含 kaggle 条目（池已移除）")
	}
	if got := m.Mode("codeg_connections"); got != SourceModeDisabled {
		t.Fatalf("codeg_connections 默认应 disabled（未接线），got %s", got)
	}
	for _, k := range []string{"three_pool.modelscope-cn", "three_pool.modelscope-ai"} {
		if got := m.Mode(k); got == SourceModeActive {
			t.Fatalf("%s 未启用应非 active，got %s", k, got)
		}
	}
	old := ParsePoolModes("kaggle:disabled,colab:cold_standby,device:disabled")
	if _, ok := old["kaggle"]; ok {
		t.Fatal("旧配置 kaggle:disabled 应容忍忽略不存入 modes")
	}
	if old.Mode("codeg_connections") != SourceModeDisabled {
		t.Fatal("旧配置解析后 codeg 仍应默认 disabled")
	}
}

// S1/S3/S5/S8: 候选 4 源全 no_data 不计 bad；active error 与 transcripts 真 error 保留红。
func TestFix2EnvelopeBadSources(t *testing.T) {
	envs := []DataSourceEnvelope{
		{Source: "codeg_connections", Expected: true, Status: DataSourceStatusNoData, Detail: "未找到 CODEG_TOKEN"},
		{Source: "three_pool.modelscope-cn", Expected: true, Status: DataSourceStatusNoData},
		{Source: "three_pool.modelscope-ai", Expected: true, Status: DataSourceStatusNoData},
		{Source: "provider_status.kaggle", Expected: true, Status: DataSourceStatusNoData},
		{Source: "three_pool.kaggle", Expected: true, Status: DataSourceStatusNoData},
		{Source: "lane_queue", Expected: true, Status: DataSourceStatusNoData, Detail: "lane 队列尚未初始化（文件不存在）"},
	}
	out := normalizeDataSourceModes(envs, DefaultPoolModes())
	if n := fix2BadSources(out); n != 0 {
		t.Fatalf("预期无数据候选源 badSources=%d want 0: %+v", n, out)
	}
	for _, e := range out {
		if strings.Contains(e.Source, "kaggle") {
			t.Fatalf("已移除源信封残留: %+v", e)
		}
		if e.Source == "codeg_connections" &&
			(e.Mode != string(SourceModeDisabled) || e.Expected || e.Status != string(SourceModeDisabled)) {
			t.Fatalf("codeg 信封应 disabled/expected=false: %+v", e)
		}
	}
	// S3 反例：active 源真故障保留红；transcripts 真 error 不被停用吞掉。
	errOut := normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "relay", Expected: true, Status: DataSourceStatusError, Error: "boom"},
		{Source: "session_transcripts", Expected: true, Status: DataSourceStatusError, Error: "permission denied"},
	}, DefaultPoolModes())
	if n := fix2BadSources(errOut); n != 2 {
		t.Fatalf("active/transcripts 真 error 应计 bad=2 got %d: %+v", n, errOut)
	}
	// transcripts 未观测（NotExist 语义，no_data）仍标停用不红。
	trOut := normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "session_transcripts", Expected: true, Status: DataSourceStatusNoData},
	}, DefaultPoolModes())
	if n := fix2BadSources(trOut); n != 0 || trOut[0].Status != string(SourceModeDisabled) {
		t.Fatalf("transcripts 未观测应停用不红: %+v", trOut)
	}
}

// S1/S2/S3/S5: presence 单向、numeric 降级、codeg 停用不降级。
func TestFix2ReconcilePresenceOneWay(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).Unix()
	ptr := func(v int64) *int64 { return &v }
	reg := func(n int64) *SessionRegistry {
		return &SessionRegistry{Known: true, Live: n, UpdatedAt: now, AgeS: ptr(0)}
	}
	relay := func(n int) *RelayState {
		return &RelayState{Reported: true, Updated: now, Groups: []RelayGroup{{ID: "g", Agents: n}}}
	}
	codeg := func(n int64) *CodegConnections {
		return &CodegConnections{Known: true, Status: DataSourceStatusOK, Count: ptr(n), UpdatedAt: now, AgeS: ptr(0)}
	}
	// 空闲常驻 registry=0 relay=1 codeg=0：ok，无失配。
	rc := buildSessionReconciliation(reg(0), "", relay(1), codeg(0), now)
	if rc.Mismatch || strings.Contains(rc.Summary, "失配") {
		t.Fatalf("registry=0/relay=1 空闲常驻不应失配: %+v summary=%s", rc.Checks, rc.Summary)
	}
	for _, c := range rc.Checks {
		if c.Status == "mismatch" {
			t.Fatalf("空闲帧 check 不应 mismatch: %+v", c)
		}
	}
	// (0,0) 与 (2,1) presence ok。
	if rc := buildSessionReconciliation(reg(0), "", relay(0), codeg(0), now); rc.Mismatch {
		t.Fatalf("(0,0) 不应失配: %+v", rc.Checks)
	}
	if rc := buildSessionReconciliation(reg(2), "", relay(1), codeg(2), now); rc.Mismatch {
		t.Fatalf("(2,1) presence 不应失配: %+v", rc.Checks)
	}
	// 反向真失配：有会话/连接无执行端注册。
	if rc := buildSessionReconciliation(reg(1), "", relay(0), codeg(1), now); !rc.Mismatch {
		t.Fatalf("registry=1/relay=0 应 mismatch: %+v", rc.Checks)
	}
	// numeric 双正差值只诊断 degraded，不 mismatch。
	rc = buildSessionReconciliation(reg(2), "", relay(2), codeg(1), now)
	if rc.Mismatch {
		t.Fatalf("registry=2/codeg=1 双正差值不应 mismatch: %+v", rc.Checks)
	}
	if rc.Checks[0].Status != "degraded" {
		t.Fatalf("registry_vs_codeg 双正差值应 degraded: %+v", rc.Checks[0])
	}
	// registry>0 且 codeg=0 仍 mismatch（会话无连接承载）。
	if rc := buildSessionReconciliation(reg(2), "", relay(1), codeg(0), now); !rc.Mismatch {
		t.Fatalf("registry=2/codeg=0 应 mismatch: %+v", rc.Checks)
	}
	// codeg 停用：summary 不降级、不含 No Data，源标 disabled。
	disabled := &CodegConnections{Status: string(SourceModeDisabled), Detail: "停用·未接线"}
	rc = buildSessionReconciliation(reg(0), "", relay(1), disabled, now)
	if rc.Mismatch || rc.Degraded || strings.Contains(rc.Summary, "No Data") {
		t.Fatalf("codeg 停用不应降级/失配: summary=%s checks=%+v", rc.Summary, rc.Checks)
	}
	if rc.Sources[2].Status != string(SourceModeDisabled) {
		t.Fatalf("codeg 源应标 disabled: %+v", rc.Sources[2])
	}
}

// S1/S6/S7: three_pool 明细与 overview 无 kaggle（源行/预算键/池/scope/卡）。
func TestFix2KaggleRemovedFromDashSurface(t *testing.T) {
	tp := collectThreePool(Config{}, "", nil)
	for _, s := range tp.Sources {
		if strings.Contains(strings.ToLower(s.Key+s.Name), "kaggle") {
			t.Fatalf("three_pool 源行残留 kaggle: %+v", s)
		}
	}
	raw, err := json.Marshal(tp)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(raw)), "kaggle") {
		t.Fatalf("three_pool JSON 含 kaggle: %s", raw)
	}
	ov := aggregateOverview(nil)
	for _, p := range ov.Pools {
		if strings.Contains(strings.ToLower(p.Pool+p.Label), "kaggle") {
			t.Fatalf("overview 池残留 kaggle: %+v", p)
		}
	}
	raw, err = json.Marshal(ov)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(raw)), "kaggle") {
		t.Fatalf("overview JSON 含 kaggle: %s", raw)
	}
	cards := providerCards([]ProviderStatus{
		{Provider: "kaggle", Kind: "leased", Backends: []ProviderBackendStatus{{Name: "kaggle-1"}}},
		{Provider: "colab", Kind: "leased", Backends: []ProviderBackendStatus{{Name: "colab-1"}}},
	}, nil, time.Unix(1_800_000_000, 0))
	for _, c := range cards {
		if strings.Contains(strings.ToLower(c.Name+c.Provider+c.ProviderKind+c.Kind), "kaggle") {
			t.Fatalf("provider 卡残留 kaggle: %+v", c)
		}
	}
	if len(cards) != 1 {
		t.Fatalf("providerCards 应只剩 colab 卡，got %d", len(cards))
	}
}
