package dash

import (
	"reflect"
	"strings"

	"github.com/stickland1101/bridge/internal/placement"
	sessionlog "github.com/stickland1101/bridge/internal/session"
	"github.com/stickland1101/bridge/internal/supplyread"
)

// 已移除源呈现面脱敏（dash-overview-fix3）：历史 DB/文件行兼容读不改库，
// 但 dash 信封（Snapshot 出口，/api/state 与 sessions/failures/tasks/
// relay/groups 同源）不下发已移除源字样。口径：
//   - 自由文本（reason/error/detail 等）中的源名替换为「已移除源」；
//   - map 键命中源名整条省略（tasks rejected_code、by_pool 等）；
//   - relay group 成员/后端/后端状态命中源名整条过滤；
//   - overview supply_alerts 中已移除池的陈旧告警整条摘除
//     （pool_agents_low:<removed> 不再呈现，DB 行本身不动，
//     产生面清退归 kaggle-removal 行）。

const removedSourceLabel = "已移除源"

// removedSourceAt 判定 s[i:] 是否以已移除源名开头（大小写不敏感）。
func removedSourceAt(s string, i int) bool {
	return i+len(removedProviderKey) <= len(s) &&
		(s[i] == 'k' || s[i] == 'K') &&
		strings.EqualFold(s[i:i+len(removedProviderKey)], removedProviderKey)
}

// containsRemovedSourceText 大小写不敏感子串判定（kaggle-1/Kaggle 均命中）。
func containsRemovedSourceText(s string) bool {
	for i := 0; i < len(s); i++ {
		if removedSourceAt(s, i) {
			return true
		}
	}
	return false
}

// sanitizeRemovedSourceText 把文本中所有源名出现替换为已移除源。
func sanitizeRemovedSourceText(s string) string {
	if !containsRemovedSourceText(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); {
		if removedSourceAt(s, i) {
			b.WriteString(removedSourceLabel)
			i += len(removedProviderKey)
			continue
		}
		b.WriteByte(s[i])
		i++
	}
	return b.String()
}

// filterRemovedSupplyAlerts 摘除已移除池的陈旧 supply 告警，保留其它池。
func filterRemovedSupplyAlerts(alerts []supplyread.Alert) []supplyread.Alert {
	out := make([]supplyread.Alert, 0, len(alerts))
	for _, a := range alerts {
		if containsRemovedSourceText(a.DedupeKey) ||
			containsRemovedSourceText(a.Object) ||
			containsRemovedSourceText(a.Summary) {
			continue
		}
		out = append(out, a)
	}
	return out
}

func filterRemovedNames(names []string) []string {
	out := make([]string, 0, len(names))
	for _, n := range names {
		if containsRemovedSourceText(n) {
			continue
		}
		out = append(out, n)
	}
	return out
}

// sanitizeRelayState 过滤 relay group 中已移除源成员/后端/状态并脱敏文本。
func sanitizeRelayState(st *RelayState) {
	if st == nil {
		return
	}
	for i := range st.Groups {
		g := &st.Groups[i]
		g.Members = filterRemovedNames(g.Members)
		g.Backends = filterRemovedNames(g.Backends)
		kept := make([]RelayBackendState, 0, len(g.BackendStates))
		for _, bs := range g.BackendStates {
			if containsRemovedSourceText(bs.Name) {
				continue
			}
			kept = append(kept, bs)
		}
		g.BackendStates = kept
	}
	sanitizeRemovedSourceValue(reflect.ValueOf(st))
}

// sanitizeSnapshotRemovedSource 是 Snapshot 信封的唯一脱敏出口：
// 先做整条摘除/过滤（supply_alerts、relay 成员），再全字段文本替换与
// map 键省略，保证下发 JSON 全文无已移除源字样（含未预见段）。
func sanitizeSnapshotRemovedSource(out *Snapshot, modes PoolModes) {
	if out == nil {
		return
	}
	out.DataSources = normalizeDataSourceModes(out.DataSources, modes)
	if out.Overview != nil {
		out.Overview.SupplyAlerts = filterRemovedSupplyAlerts(out.Overview.SupplyAlerts)
		out.Overview.DataSources = normalizeDataSourceModes(out.Overview.DataSources, modes)
	}
	sanitizeRelayState(out.Relay)
	// Snapshot 浅拷贝共享的 map/slice 先深拷贝，脱敏不污染采集缓存
	// （历史行原样保留在 c.snap，呈现副本才替换/省略）。
	for i := range out.Sessions {
		if out.Sessions[i].Events != nil {
			ev := make([]sessionlog.Event, len(out.Sessions[i].Events))
			copy(ev, out.Sessions[i].Events)
			out.Sessions[i].Events = ev
		}
	}
	for i := range out.Tasks {
		if out.Tasks[i].RejectedCode != nil {
			rc := make(map[string]string, len(out.Tasks[i].RejectedCode))
			for k, v := range out.Tasks[i].RejectedCode {
				rc[k] = v
			}
			out.Tasks[i].RejectedCode = rc
		}
	}
	if out.Pins != nil {
		pins := make(map[string]placement.Pin, len(out.Pins))
		for k, v := range out.Pins {
			pins[k] = v
		}
		out.Pins = pins
	}
	sanitizeRemovedSourceValue(reflect.ValueOf(out))
	for i := range out.Tasks {
		if len(out.Tasks[i].RejectedCode) == 0 {
			out.Tasks[i].RejectedCode = nil // 全省略时字段不出（omitempty）
		}
	}
}

// sanitizeRemovedSourceValue 反射遍历可写字段：string 替换、map 键命中
// 省略、struct/slice/ptr/interface 递归。未导出字段不碰（不下发）。
func sanitizeRemovedSourceValue(v reflect.Value) {
	if !v.IsValid() {
		return
	}
	switch v.Kind() {
	case reflect.Pointer, reflect.Interface:
		if !v.IsNil() {
			sanitizeRemovedSourceValue(v.Elem())
		}
	case reflect.Struct:
		for i := 0; i < v.NumField(); i++ {
			if v.Field(i).CanSet() {
				sanitizeRemovedSourceValue(v.Field(i))
			}
		}
	case reflect.Slice, reflect.Array:
		for i := 0; i < v.Len(); i++ {
			sanitizeRemovedSourceValue(v.Index(i))
		}
	case reflect.Map:
		if v.IsNil() {
			return
		}
		for _, k := range v.MapKeys() {
			if k.Kind() == reflect.String && containsRemovedSourceText(k.String()) {
				v.SetMapIndex(k, reflect.Value{})
				continue
			}
			// map 值不可寻址：拷贝到可写副本脱敏后写回。
			cp := reflect.New(v.Type().Elem()).Elem()
			cp.Set(v.MapIndex(k))
			sanitizeRemovedSourceValue(cp)
			v.SetMapIndex(k, cp)
		}
	case reflect.String:
		if v.CanSet() {
			v.SetString(sanitizeRemovedSourceText(v.String()))
		}
	}
}
