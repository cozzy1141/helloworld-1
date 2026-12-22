package sched

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// dynamicNullPaths 返回 JSON 里 dynamic 段（顶层 policy.dynamic 与
// routing.dynamic）内部的 null 路径。dynamic 段是可选的：nil 指针应当被
// omitempty 省略，而不是序列化成 null；非 nil 时也不应含 null 子字段。
func dynamicNullPaths(t *testing.T, raw []byte) []string {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("不是合法 JSON: %v\n%s", err, raw)
	}
	var out []string
	var walk func(prefix string, v any)
	walk = func(prefix string, v any) {
		switch x := v.(type) {
		case nil:
			out = append(out, prefix)
		case map[string]any:
			for k, vv := range x {
				walk(prefix+"."+k, vv)
			}
		case []any:
			for i, vv := range x {
				walk(fmt.Sprintf("%s[%d]", prefix, i), vv)
			}
		}
	}
	if v, ok := doc["dynamic"]; ok {
		walk("dynamic", v)
	}
	if r, ok := doc["routing"].(map[string]any); ok {
		if v, ok := r["dynamic"]; ok {
			walk("routing.dynamic", v)
		}
	}
	return out
}

// TestDynamicJSONNeverSerializesNull 是 dynamic:null 的失败夹具：
// 未初始化的 DynamicPolicy（Breaker.Enabled=nil）曾序列化出
// "enabled":null；nil 的 RoutingPolicy.Dynamic 曾序列化出 "dynamic":null。
// 现在的契约是：nil 指针省略，显式 false/true 保留，非 nil 段内无 null。
func TestDynamicJSONNeverSerializesNull(t *testing.T) {
	falseV, trueV := false, true
	cases := []struct {
		name string
		v    any
	}{
		{"default-policy", DefaultPolicy()},
		{"zero-policy", Policy{}},
		{"zero-dynamic", Policy{Dynamic: &DynamicPolicy{}}},
		{"capacity-only-dynamic", Policy{Dynamic: &DynamicPolicy{Capacity: 7}}},
		{"zero-routing", RoutingPolicy{}},
		{"routing-dynamic-false", RoutingPolicy{Dynamic: &falseV}},
		{"routing-dynamic-true", RoutingPolicy{Dynamic: &trueV}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := json.Marshal(tc.v)
			if err != nil {
				t.Fatal(err)
			}
			if nulls := dynamicNullPaths(t, raw); len(nulls) > 0 {
				t.Fatalf("dynamic 段不应含 null，得到 %v: %s", nulls, raw)
			}
			if strings.Contains(string(raw), `"dynamic":null`) {
				t.Fatalf("不应输出 dynamic:null: %s", raw)
			}
		})
	}
}

// TestDynamicNullOnDiskRoundTripsWithoutNull：旧文件里显式的
// "dynamic":null / "routing":{"dynamic":null} 读入后是未配置（nil），
// 再保存不得把 null 写回去；生效值仍走默认（capacity=0 不限，breaker 有值）。
func TestDynamicNullOnDiskRoundTripsWithoutNull(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sched.json")
	fixture := `{"mode":"observe","dynamic":null,"routing":{"mode":"priority","dynamic":null}}`
	if err := os.WriteFile(path, []byte(fixture), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := LoadPolicy(path)
	if err != nil {
		t.Fatal(err)
	}
	if p.Dynamic != nil {
		t.Fatalf("dynamic:null 应读成未配置(nil)，得到 %+v", p.Dynamic)
	}
	if p.Routing.Dynamic != nil {
		t.Fatalf("routing.dynamic:null 应读成未配置(nil)，得到 %v", *p.Routing.Dynamic)
	}
	d := p.EffectiveDynamic()
	if d.Capacity != 0 || !d.Breaker.IsEnabled() || d.Breaker.WindowS <= 0 ||
		d.Breaker.MinSamples <= 0 || d.Breaker.FailureRatio <= 0 || d.Breaker.CooldownS <= 0 {
		t.Fatalf("dynamic 生效默认值不符: %+v", d)
	}
	if err := SavePolicy(path, p); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), `"dynamic":null`) {
		t.Fatalf("保存后不应保留 dynamic:null:\n%s", raw)
	}
	if nulls := dynamicNullPaths(t, raw); len(nulls) > 0 {
		t.Fatalf("保存后 dynamic 段不应含 null %v:\n%s", nulls, raw)
	}
}

// TestDynamicExplicitValuesSurviveOmitempty：omitempty 只能省略 nil，
// 显式 false/true 与显式配置必须原样保留。
func TestDynamicExplicitValuesSurviveOmitempty(t *testing.T) {
	for _, want := range []bool{false, true} {
		want := want
		t.Run("routing-"+strconv.FormatBool(want), func(t *testing.T) {
			p := DefaultPolicy()
			p.Routing.Dynamic = &want
			raw, err := json.Marshal(p)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(raw), `"dynamic":`+strconv.FormatBool(want)) {
				t.Fatalf("显式 routing.dynamic=%v 被省略: %s", want, raw)
			}
			var back Policy
			if err := json.Unmarshal(raw, &back); err != nil {
				t.Fatal(err)
			}
			if back.Routing.Dynamic == nil || *back.Routing.Dynamic != want {
				t.Fatalf("routing.dynamic 往返丢失: want=%v got=%v", want, back.Routing.Dynamic)
			}
		})
	}

	p := DefaultPolicy()
	p.Dynamic = &DynamicPolicy{Capacity: 7, Breaker: BreakerPolicy{
		Enabled: boolPtr(true), WindowS: 60, MinSamples: 5, FailureRatio: 0.6, CooldownS: 120,
	}}
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"dynamic":{"capacity":7`) {
		t.Fatalf("显式 dynamic 配置被省略: %s", raw)
	}
	var back Policy
	if err := json.Unmarshal(raw, &back); err != nil {
		t.Fatal(err)
	}
	if back.Dynamic == nil || back.Dynamic.Capacity != 7 || back.Dynamic.Breaker.WindowS != 60 {
		t.Fatalf("dynamic 往返丢失: %+v", back.Dynamic)
	}
}
