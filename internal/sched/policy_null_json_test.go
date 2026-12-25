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

// policyNullPaths 返回整份 JSON 文档里的全部 null 路径。
func policyNullPaths(t *testing.T, raw []byte) []string {
	t.Helper()
	var doc any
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
	walk("$", doc)
	return out
}

var policyBoolPtrNulls = []string{
	`"include_local":null`,
	`"failover_on_drop":null`,
	`"include_leased_pools":null`,
}

// TestPolicyBoolPtrJSONNeverSerializesNull 是三处残余 null 的失败夹具：
// Routing.IncludeLocal / Routing.FailoverOnDrop / Floor.IncludeLeasedPools
// 都是 *bool 且 normalize 不补默认值（nil=未配置，读侧 accessor 把 nil
// 当默认 false；floor 还要靠“键是否显式出现”区分未配置与显式 false）。
// 未加 omitempty 时 nil 序列化成 null 写回 sched.json。
// 契约（同 dynamic 先例）：nil 指针省略，显式 false/true 原样保留。
func TestPolicyBoolPtrJSONNeverSerializesNull(t *testing.T) {
	cases := []struct {
		name string
		v    any
	}{
		{"default-policy", DefaultPolicy()},
		{"zero-policy", Policy{}},
		{"zero-routing", RoutingPolicy{}},
		{"zero-floor", FloorPolicy{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := json.Marshal(tc.v)
			if err != nil {
				t.Fatal(err)
			}
			for _, bad := range policyBoolPtrNulls {
				if strings.Contains(string(raw), bad) {
					t.Fatalf("不应输出 %s: %s", bad, raw)
				}
			}
		})
	}
}

// TestPolicyJSONNoNullAnywhere：默认/零值 policy 直 marshal 整份文档无
// null——含 order 切片、local/remote/agents map 及其余 *bool/*int 指针
// （nil/空省略，读侧 normalize 回填，nil 与空语义等价）。
func TestPolicyJSONNoNullAnywhere(t *testing.T) {
	cases := []struct {
		name string
		v    any
	}{
		{"default-policy", DefaultPolicy()},
		{"zero-policy", Policy{}},
		{"zero-routing", RoutingPolicy{}},
		{"zero-floor", FloorPolicy{}},
		{"zero-plateau", Policy{Plateau: &PlateauPolicy{}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := json.Marshal(tc.v)
			if err != nil {
				t.Fatal(err)
			}
			if nulls := policyNullPaths(t, raw); len(nulls) > 0 {
				t.Fatalf("整份文档不应含 null %v: %s", nulls, raw)
			}
		})
	}
}

// TestPolicyBoolPtrNullOnDiskRoundTripsWithoutNull：旧 sched.json 里显式的
// 三处 null 读入后是未配置（nil，生效值走默认 false），再保存不得把 null
// 写回去；经 LoadPolicy(normalize)+SavePolicy 的整份文档不应含任何 null。
func TestPolicyBoolPtrNullOnDiskRoundTripsWithoutNull(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sched.json")
	fixture := `{"mode":"observe",` +
		`"routing":{"mode":"priority","include_local":null,"failover_on_drop":null},` +
		`"floor":{"include_leased_pools":null}}`
	if err := os.WriteFile(path, []byte(fixture), 0o600); err != nil {
		t.Fatal(err)
	}
	p, floorKnown, err := LoadPolicyWithStatus(path)
	if err != nil {
		t.Fatal(err)
	}
	if floorKnown {
		t.Fatal("include_leased_pools:null 不应算显式配置")
	}
	if p.Routing.IncludeLocal != nil || p.Routing.FailoverOnDrop != nil ||
		p.Floor.IncludeLeasedPools != nil {
		t.Fatalf("null 应读成未配置(nil): routing=%+v floor=%+v", p.Routing, p.Floor)
	}
	if p.Routing.IncludeLocalEnabled() || p.Routing.FailoverOnDropEnabled() ||
		p.Floor.IncludesLeasedPools() {
		t.Fatal("未配置时生效值应为默认 false")
	}
	if err := SavePolicy(path, p); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range policyBoolPtrNulls {
		if strings.Contains(string(raw), bad) {
			t.Fatalf("保存后不应保留 %s:\n%s", bad, raw)
		}
	}
	if nulls := policyNullPaths(t, raw); len(nulls) > 0 {
		t.Fatalf("保存后整份文档不应含 null %v:\n%s", nulls, raw)
	}
	// 保存后的文件再读一遍：键已省略，Load 以 DefaultPolicy 为底，
	// 三指针回填为默认 false 指针（非 nil），但 floor 已知性仍为
	// 未配置（known=false），生效值仍为 false——omitempty 不得把
	// 未配置洗成显式配置。
	p2, floorKnown2, err := LoadPolicyWithStatus(path)
	if err != nil {
		t.Fatal(err)
	}
	if floorKnown2 || p2.Routing.IncludeLocalEnabled() ||
		p2.Routing.FailoverOnDropEnabled() || p2.Floor.IncludesLeasedPools() {
		t.Fatalf("往返后应仍为未配置且生效 false: known=%v routing=%+v floor=%+v",
			floorKnown2, p2.Routing, p2.Floor)
	}
}

// TestPolicyBoolPtrExplicitValuesSurviveOmitempty：omitempty 只能省略 nil
// 指针，显式 false/true 必须原样保留（读侧区分未配置 vs 显式 false，
// 尤其 floor.include_leased_pools 的启用门已知性）。
func TestPolicyBoolPtrExplicitValuesSurviveOmitempty(t *testing.T) {
	for _, want := range []bool{false, true} {
		want := want
		t.Run(strconv.FormatBool(want), func(t *testing.T) {
			p := DefaultPolicy()
			p.Routing.IncludeLocal = &want
			p.Routing.FailoverOnDrop = &want
			p.Floor.IncludeLeasedPools = &want
			raw, err := json.Marshal(p)
			if err != nil {
				t.Fatal(err)
			}
			for _, key := range []string{"include_local", "failover_on_drop", "include_leased_pools"} {
				if !strings.Contains(string(raw), `"`+key+`":`+strconv.FormatBool(want)) {
					t.Fatalf("显式 %s=%v 被省略: %s", key, want, raw)
				}
			}
			var back Policy
			if err := json.Unmarshal(raw, &back); err != nil {
				t.Fatal(err)
			}
			if back.Routing.IncludeLocal == nil || *back.Routing.IncludeLocal != want ||
				back.Routing.FailoverOnDrop == nil || *back.Routing.FailoverOnDrop != want ||
				back.Floor.IncludeLeasedPools == nil || *back.Floor.IncludeLeasedPools != want {
				t.Fatalf("显式值往返丢失: want=%v routing=%+v floor=%+v", want, back.Routing, back.Floor)
			}
		})
	}

	// 旧文件显式 true/false 仍可解析且已知性正确。
	dir := t.TempDir()
	path := filepath.Join(dir, "sched.json")
	fixture := `{"routing":{"include_local":true,"failover_on_drop":false},` +
		`"floor":{"include_leased_pools":false}}`
	if err := os.WriteFile(path, []byte(fixture), 0o600); err != nil {
		t.Fatal(err)
	}
	p, floorKnown, err := LoadPolicyWithStatus(path)
	if err != nil {
		t.Fatal(err)
	}
	if !floorKnown || !p.Routing.IncludeLocalEnabled() ||
		p.Routing.FailoverOnDropEnabled() || p.Floor.IncludesLeasedPools() {
		t.Fatalf("显式值解析不符: known=%v routing=%+v floor=%+v", floorKnown, p.Routing, p.Floor)
	}
}
