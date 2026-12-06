package dash

import (
	"bytes"
	"encoding/json"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/sessionlog"
)

// jsonTagSet 返回结构体全部 json tag 名（去掉 ,omitempty 等选项）。
func jsonTagSet(t *testing.T, v any) map[string]bool {
	t.Helper()
	typ := reflect.TypeOf(v)
	out := map[string]bool{}
	for i := 0; i < typ.NumField(); i++ {
		tag := typ.Field(i).Tag.Get("json")
		name := strings.Split(tag, ",")[0]
		if name == "" || name == "-" {
			continue
		}
		out[name] = true
	}
	if len(out) == 0 {
		t.Fatalf("no json tags on %T", v)
	}
	return out
}

// pageThreePoolSegment 截取 Page 中三池渲染函数的代码段（metricValue 到
// renderGrid 之间），该段内 m.=RuntimeMetric、l.=LeaseDetail、s.=来源、
// g.=启用门，与手工盘点一致。
func pageThreePoolSegment(t *testing.T) string {
	t.Helper()
	start := strings.Index(Page, "function metricValue(")
	if start < 0 {
		t.Fatal("metricValue not found in Page")
	}
	rest := Page[start:]
	end := strings.Index(rest, "function renderGrid(")
	if end < 0 {
		t.Fatal("renderGrid not found in Page")
	}
	return rest[:end]
}

func fieldSet(re *regexp.Regexp, seg string) map[string]bool {
	out := map[string]bool{}
	for _, m := range re.FindAllStringSubmatch(seg, -1) {
		out[m[1]] = true
	}
	return out
}

// TestPageThreePoolFieldContract 契约测试：Page 三池渲染引用的 RuntimeMetric /
// LeaseDetail 字段名必须全部存在于对应结构体的 json tag 集合中（防再漂移）。
// 2026-12-06 故障即此类漂移：页面读 m.effective_start_p95 / m.interruption_loss，
// 而 API tag 是 effective_start_p95_s / interruption_loss_min，导致恒 undefined。
func TestPageThreePoolFieldContract(t *testing.T) {
	seg := pageThreePoolSegment(t)
	metricFields := fieldSet(regexp.MustCompile(`\bm\.([a-z_][a-z0-9_]*)`), seg)
	leaseFields := fieldSet(regexp.MustCompile(`\bl\.([a-z_][a-z0-9_]*)`), seg)

	metricTags := jsonTagSet(t, RuntimeMetric{})
	for f := range metricFields {
		if !metricTags[f] {
			t.Errorf("page references m.%s but RuntimeMetric has no such json tag (tags=%v)", f, metricTags)
		}
	}
	for _, want := range []string{"source", "effective_minutes", "completion_rate", "effective_start_p95_s", "interruption_loss_min", "median_rul_s", "samples", "state"} {
		if !metricFields[want] {
			t.Errorf("page metric rendering no longer references m.%s; inventory changed, update this test deliberately", want)
		}
	}
	if strings.Contains(Page, "m.effective_start_p95,'") || strings.Contains(Page, "m.interruption_loss,'") {
		t.Error("page still references drifted field names m.effective_start_p95 / m.interruption_loss")
	}

	leaseTags := jsonTagSet(t, LeaseDetail{})
	for f := range leaseFields {
		if !leaseTags[f] {
			t.Errorf("page references l.%s but LeaseDetail has no such json tag (tags=%v)", f, leaseTags)
		}
	}
	// leaseCompare 用 a/b 作参数名，单独核对该函数内字段。
	cmpFn := extractJSFunction(t, Page, "leaseCompare")
	for f := range fieldSet(regexp.MustCompile(`\b[ab]\.([a-z_][a-z0-9_]*)`), cmpFn) {
		if !leaseTags[f] {
			t.Errorf("leaseCompare references %s.%s but LeaseDetail has no such json tag", "a/b", f)
		}
	}
	for _, want := range []string{"source", "account", "backend", "status", "role", "expires_at", "s_h_30m", "s_h_2h", "rul_s", "busy", "draining", "degraded", "updated"} {
		if !leaseTags[want] {
			t.Fatalf("LeaseDetail tag inventory missing %s", want)
		}
	}
}

// extractJSFunction 从页面脚本中按花括号深度提取一个 function 定义（跳过
// 字符串字面量内的花括号）。
func extractJSFunction(t *testing.T, src, name string) string {
	t.Helper()
	at := strings.Index(src, "function "+name+"(")
	if at < 0 {
		t.Fatalf("function %s not found in Page", name)
	}
	open := strings.IndexByte(src[at:], '{')
	if open < 0 {
		t.Fatalf("function %s has no body", name)
	}
	open += at
	depth := 0
	var quote byte
	for i := open; i < len(src); i++ {
		c := src[i]
		if quote != 0 {
			if c == '\\' {
				i++
				continue
			}
			if c == quote {
				quote = 0
			}
			continue
		}
		switch c {
		case '\'', '"':
			quote = c
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return src[at : i+1]
			}
		}
	}
	t.Fatalf("function %s unterminated", name)
	return ""
}

func runNodeScript(t *testing.T, script string) string {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skipf("node not available (%v); static assertions above still apply", err)
	}
	path := filepath.Join(t.TempDir(), "probe.js")
	if err := os.WriteFile(path, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(node, path)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("node probe failed: %v\nstderr=%s\nscript=%s", err, stderr.String(), script)
	}
	return strings.TrimSpace(string(out))
}

// TestPageCompletionRatePercentScaling 完成率是 0..1 分数，渲染须乘100。
// 期望按现有 metricValue 格式化语义（整数 toFixed(0)，非整数 toFixed(1)）：
// 0→"0%"、0.42→"42%"（JS 中 0.42*100===42 为精确整数）、1→"100%"。
func TestPageCompletionRatePercentScaling(t *testing.T) {
	if !strings.Contains(Page, "function percentValue(v)") {
		t.Fatal("percentValue helper missing")
	}
	if !strings.Contains(Page, "Number(v)*100") {
		t.Fatal("percentValue does not multiply by 100")
	}
	if !strings.Contains(Page, "percentValue(m.completion_rate)") {
		t.Fatal("metrics card does not render completion_rate via percentValue")
	}
	if strings.Contains(Page, "metricValue(m.completion_rate,") {
		t.Fatal("metrics card still renders raw 0..1 completion_rate with '%' suffix")
	}
	t.Run("node execution", func(t *testing.T) {
		script := extractJSFunction(t, Page, "metricValue") + "\n" +
			extractJSFunction(t, Page, "percentValue") + "\n" +
			"const cases=[0,0.42,1,0.425,null,undefined];\n" +
			"console.log(JSON.stringify(cases.map(function(v){return percentValue(v)})));\n"
		var got []string
		if err := json.Unmarshal([]byte(runNodeScript(t, script)), &got); err != nil {
			t.Fatalf("decode probe output: %v", err)
		}
		want := []string{"0%", "42%", "100%", "42.5%", "暂无数据", "暂无数据"}
		if len(got) != len(want) {
			t.Fatalf("percent probe = %v, want %v", got, want)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("percent probe[%d] = %q, want %q (all=%v)", i, got[i], want[i], got)
			}
		}
	})
}

func decodeParams(t *testing.T, body string) leaseParamsFile {
	t.Helper()
	var p leaseParamsFile
	if err := json.Unmarshal([]byte(body), &p); err != nil {
		t.Fatalf("decode params: %v", err)
	}
	return p
}

// TestMetricForMergesEventsWithParamsMedianRUL events 路径与 params 路径
// 合并：EffectiveMinutes/CompletionRate/P95/Loss 取 events，MedianRULSeconds
// 取 params 中该 provider、rul_samples>=5 租约 RUL 的中位数。
func TestMetricForMergesEventsWithParamsMedianRUL(t *testing.T) {
	events := sessionMetric{Samples: 2, Minutes: 100, Completed: 1, Ended: 2, Starts: []float64{10, 20}, LossMin: 5}
	params := decodeParams(t, `{"leases":[
		{"provider":"colab","rul_median_s":100,"rul_samples":5},
		{"provider":"colab","rul_median_s":300,"rul_samples":10},
		{"provider":"colab","rul_median_s":999,"rul_samples":4},
		{"provider":"kaggle","rul_median_s":10000,"rul_samples":99}
	]}`)
	m := metricFor("colab", params, events)
	if m.EffectiveMinutes == nil || *m.EffectiveMinutes != 100 {
		t.Fatalf("EffectiveMinutes = %v, want events value 100", m.EffectiveMinutes)
	}
	if m.CompletionRate == nil || *m.CompletionRate != 0.5 {
		t.Fatalf("CompletionRate = %v, want 0.5", m.CompletionRate)
	}
	if m.EffectiveStartP95 == nil || *m.EffectiveStartP95 != 20 {
		t.Fatalf("EffectiveStartP95 = %v, want p95 of [10 20] = 20", m.EffectiveStartP95)
	}
	if m.InterruptionLoss == nil || *m.InterruptionLoss != 5 {
		t.Fatalf("InterruptionLoss = %v, want 5", m.InterruptionLoss)
	}
	if m.MedianRULSeconds == nil || *m.MedianRULSeconds != 200 {
		t.Fatalf("MedianRULSeconds = %v, want median(100,300)=200 (samples>=5, provider=colab)", m.MedianRULSeconds)
	}
	if m.Samples != 2 || m.State != "已由 sessions.jsonl 观测" {
		t.Fatalf("Samples/State = %d/%q", m.Samples, m.State)
	}

	// 奇数个达标样本取中间值；无 params 时 MedianRUL 保持 nil。
	odd := decodeParams(t, `{"leases":[
		{"provider":"colab","rul_median_s":100,"rul_samples":5},
		{"provider":"colab","rul_median_s":300,"rul_samples":5},
		{"provider":"colab","rul_median_s":200,"rul_samples":5}
	]}`)
	if got := metricFor("colab", odd, events).MedianRULSeconds; got == nil || *got != 200 {
		t.Fatalf("odd median = %v, want 200", got)
	}
	if got := metricFor("colab", leaseParamsFile{}, events).MedianRULSeconds; got != nil {
		t.Fatalf("no-params MedianRULSeconds = %v, want nil", *got)
	}

	// params-only 路径：其余字段维持原均值口径，RUL 同样取达标样本中位数，
	// 样本不足（<5）时为 nil。
	only := decodeParams(t, `{"leases":[
		{"provider":"colab","effective_minutes_24h":10,"completion_rate_24h":0.4,"effective_start_p95_s_24h":100,"interruption_loss_min_24h":2,"rul_median_s":100,"rul_samples":5},
		{"provider":"colab","effective_minutes_24h":30,"completion_rate_24h":0.6,"effective_start_p95_s_24h":300,"interruption_loss_min_24h":4,"rul_median_s":300,"rul_samples":5}
	]}`)
	m2 := metricFor("colab", only, sessionMetric{})
	if m2.EffectiveMinutes == nil || *m2.EffectiveMinutes != 40 || m2.CompletionRate == nil || *m2.CompletionRate != 0.5 || m2.EffectiveStartP95 == nil || *m2.EffectiveStartP95 != 200 || m2.InterruptionLoss == nil || *m2.InterruptionLoss != 6 {
		t.Fatalf("params-only metrics = %+v", m2)
	}
	if m2.MedianRULSeconds == nil || *m2.MedianRULSeconds != 200 {
		t.Fatalf("params-only MedianRULSeconds = %v, want median 200", m2.MedianRULSeconds)
	}
	thin := decodeParams(t, `{"leases":[{"provider":"colab","rul_median_s":100,"rul_samples":4}]}`)
	if got := metricFor("colab", thin, sessionMetric{}).MedianRULSeconds; got != nil {
		t.Fatalf("samples<5 MedianRULSeconds = %v, want nil", *got)
	}
}

func backendsOf(leases []LeaseDetail) []string {
	out := make([]string, len(leases))
	for i, l := range leases {
		out[i] = l.Backend
	}
	return out
}

// TestSortLeasesLiveFirst 活租约优先：active/starting → draining → 其余
// （组内到期时间倒序）→ lost/expired（含到期已过）沉底。
func TestSortLeasesLiveFirst(t *testing.T) {
	const now = int64(1700000000)
	leases := []LeaseDetail{
		{Backend: "lost-future", Source: "colab", Status: "lost", ExpiresAt: now + 9000},
		{Backend: "other-early", Source: "colab", Status: "standby", ExpiresAt: now + 500},
		{Backend: "active-draining", Source: "colab", Status: "active", Draining: true, ExpiresAt: now + 5000},
		{Backend: "active-expired-time", Source: "colab", Status: "active", ExpiresAt: now - 10},
		{Backend: "active-early", Source: "colab", Status: "active", ExpiresAt: now + 1000},
		{Backend: "expired-status", Source: "colab", Status: "expired", ExpiresAt: now + 8000},
		{Backend: "other-draining", Source: "colab", Status: "paused", Draining: true, ExpiresAt: now + 4000},
		{Backend: "starting-late", Source: "colab", Status: "starting", ExpiresAt: now + 2000},
		{Backend: "other-late", Source: "colab", Status: "standby", ExpiresAt: now + 3000},
	}
	sortLeasesLiveFirst(leases, now)
	want := []string{"starting-late", "active-early", "active-draining", "other-draining", "other-late", "other-early", "lost-future", "expired-status", "active-expired-time"}
	got := backendsOf(leases)
	if len(got) != len(want) {
		t.Fatalf("sorted = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("sorted[%d]=%q, want %q (all=%v)", i, got[i], want[i], got)
		}
	}
	// 同级同到期时间以 backend 升序为确定性 tie-break，与输入顺序无关。
	tie := []LeaseDetail{
		{Backend: "b", Source: "colab", Status: "active", ExpiresAt: now + 100},
		{Backend: "a", Source: "colab", Status: "ACTIVE", ExpiresAt: now + 100},
	}
	sortLeasesLiveFirst(tie, now)
	if tie[0].Backend != "a" || tie[1].Backend != "b" {
		t.Fatalf("tie-break = %v, want [a b]", backendsOf(tie))
	}
}

// TestPageLeaseSortLiveFirst 前端与后端同口径排序（双保险：API 顺序变化时
// 页面仍活租约先行）：静态锚点 + node 实测同一序列。
func TestPageLeaseSortLiveFirst(t *testing.T) {
	for _, want := range []string{"function leaseTier(l)", "function leaseCompare(a,b)", ".slice().sort(leaseCompare)"} {
		if !strings.Contains(Page, want) {
			t.Fatalf("Page missing %q", want)
		}
	}
	t.Run("node execution", func(t *testing.T) {
		driver := `
var now=Math.floor(Date.now()/1000);
var leases=[
 {backend:"lost-future",source:"colab",status:"lost",expires_at:now+9000},
 {backend:"other-early",source:"colab",status:"standby",expires_at:now+500},
 {backend:"active-draining",source:"colab",status:"active",draining:true,expires_at:now+5000},
 {backend:"active-expired-time",source:"colab",status:"active",expires_at:now-10},
 {backend:"active-early",source:"colab",status:"active",expires_at:now+1000},
 {backend:"expired-status",source:"colab",status:"expired",expires_at:now+8000},
 {backend:"other-draining",source:"colab",status:"paused",draining:true,expires_at:now+4000},
 {backend:"starting-late",source:"colab",status:"starting",expires_at:now+2000},
 {backend:"other-late",source:"colab",status:"standby",expires_at:now+3000}
];
console.log(JSON.stringify(leases.slice().sort(leaseCompare).map(function(l){return l.backend})));
`
		script := extractJSFunction(t, Page, "leaseTier") + "\n" + extractJSFunction(t, Page, "leaseCompare") + "\n" + driver
		var got []string
		if err := json.Unmarshal([]byte(runNodeScript(t, script)), &got); err != nil {
			t.Fatalf("decode probe output: %v", err)
		}
		want := []string{"starting-late", "active-early", "active-draining", "other-draining", "other-late", "other-early", "lost-future", "expired-status", "active-expired-time"}
		if len(got) != len(want) {
			t.Fatalf("js sorted = %v, want %v", got, want)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("js sorted[%d]=%q, want %q (all=%v)", i, got[i], want[i], got)
			}
		}
	})
}

// TestCollectThreePoolObservedEmptyState 与活租约先行接线：source 已观测但
// 24h Samples=0 时 State 为「近24h无会话」；source 缺失时不冒充该状态。
func TestCollectThreePoolObservedEmptyStateAndLiveFirst(t *testing.T) {
	dir := t.TempDir()
	policy := filepath.Join(dir, "sched.json")
	lease := filepath.Join(dir, "colab.json")
	if err := os.WriteFile(policy, []byte(`{"floor":{"include_leased_pools":false}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// 文件内 lost 在前、活租约在后：默认序应让活的先行（4102444800=2100 年，
	// 1000000000=2001 年，与真实 now 无关地一活一死）。
	body := `{"updated":1700000000,"leases":[
		{"backend":"colab-lost","account":"a","id":"L-old","status":"lost","expires_at":1000000000},
		{"backend":"colab-live","account":"a","id":"L-live","status":"active","expires_at":4102444800}
	]}`
	if err := os.WriteFile(lease, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	state := collectThreePool(Config{
		ColabLeasePath:        lease,
		LeaseParamsPath:       filepath.Join(dir, "missing-params.json"),
		KaggleLeasePath:       filepath.Join(dir, "missing-kaggle.json"),
		ModelScopeCNLeasePath: filepath.Join(dir, "missing-ms-cn.json"),
		ModelScopeAILeasePath: filepath.Join(dir, "missing-ms-ai.json"),
	}, policy, nil)
	if len(state.Leases) != 2 || state.Leases[0].Backend != "colab-live" || state.Leases[1].Backend != "colab-lost" {
		t.Fatalf("collect leases order = %v, want [colab-live colab-lost]", backendsOf(state.Leases))
	}
	bySource := map[string]RuntimeMetric{}
	for _, m := range state.Metrics {
		bySource[m.Source] = m
	}
	if m := bySource["colab"]; m.Samples != 0 || m.State != "近24h无会话" {
		t.Fatalf("colab empty metric = %+v, want Samples=0 State=近24h无会话", m)
	}
	if m := bySource["kaggle"]; m.Samples != 0 || m.State == "近24h无会话" {
		t.Fatalf("kaggle missing-source metric = %+v, must not claim 近24h无会话", m)
	}
	if !strings.Contains(Page, "近24h无会话") || !strings.Contains(Page, "Number(m.samples)>0") {
		t.Fatal("Page missing 近24h无会话 empty-pool branch")
	}
}

// TestMeasureSessionMigrateNoDoubleCount 有效运行分钟口径复核：MIGRATE 不关
// 区间、不重置 connected——无 DISCONNECT 的迁移只数一次、只记一个 Starts；
// 有 DISCONNECT 的迁移间隙进 LossMin 不进 Minutes。数值与手算区间一致即
// 证明无双计（修前/修后同值：本次不改计数数学，仅补口径注释与此证明）。
func TestMeasureSessionMigrateNoDoubleCount(t *testing.T) {
	ev := func(ts int64, kind, backend string) sessionlog.Event {
		return sessionlog.Event{TS: ts, ID: "s1", Kind: kind, Backend: backend}
	}
	tests := []struct {
		name       string
		events     []sessionlog.Event
		wantMin    float64
		wantLoss   float64
		wantStarts []float64
	}{
		{
			name: "migrate without disconnect counts once",
			events: []sessionlog.Event{
				ev(1000, sessionlog.KindStart, "colab-a"),
				ev(1010, sessionlog.KindConnect, "colab-a"),
				ev(1100, sessionlog.KindMigrate, "colab-b"),
				ev(1110, sessionlog.KindResume, "colab-b"),
				ev(1200, sessionlog.KindEnd, "colab-b"),
			},
			wantMin: 190.0 / 60, wantLoss: 0, wantStarts: []float64{10},
		},
		{
			name: "migrate with disconnect splits minutes and loss",
			events: []sessionlog.Event{
				ev(1000, sessionlog.KindStart, "colab-a"),
				ev(1010, sessionlog.KindConnect, "colab-a"),
				ev(1100, sessionlog.KindDisconnect, "colab-a"),
				ev(1110, sessionlog.KindMigrate, "colab-b"),
				ev(1130, sessionlog.KindResume, "colab-b"),
				ev(1200, sessionlog.KindEnd, "colab-b"),
			},
			wantMin: 160.0 / 60, wantLoss: 30.0 / 60, wantStarts: []float64{10, 130},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			events := append([]sessionlog.Event(nil), tt.events...)
			m, source, ok := measureSession(events, 0, 1300)
			if !ok || source != "colab" || m.Samples != 1 || m.Completed != 1 || m.Ended != 1 {
				t.Fatalf("measure = %+v source=%q ok=%v", m, source, ok)
			}
			if math.Abs(m.Minutes-tt.wantMin) > 1e-9 || math.Abs(m.LossMin-tt.wantLoss) > 1e-9 {
				t.Fatalf("Minutes=%v LossMin=%v, want %v/%v", m.Minutes, m.LossMin, tt.wantMin, tt.wantLoss)
			}
			if len(m.Starts) != len(tt.wantStarts) {
				t.Fatalf("Starts=%v, want %v", m.Starts, tt.wantStarts)
			}
			for i := range tt.wantStarts {
				if m.Starts[i] != tt.wantStarts[i] {
					t.Fatalf("Starts[%d]=%v, want %v (all-%v)", i, m.Starts[i], tt.wantStarts[i], m.Starts)
				}
			}
		})
	}
}
