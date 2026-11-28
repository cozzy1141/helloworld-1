// Package mcpregistry 维护 bridge 侧的 MCP 工具联邦注册表。
//
// 每个运行时把自己的 MCP server 经 tools/list 得到的工具批量同步上来，
// 注册表保存 {toolName, inputSchema, serverId, backendAllowList,
// runtimeAllowList, version}。这里是工具 JSON Schema 的唯一存放处：
// A2A AgentCard 只放散文 skill，机器可读 schema 一律走 mcp-tools Extension。
//
// 同步合并策略（确定性）：
//   - 主键是 (serverId, toolName)；不同 serverId 的同名工具各占一条记录。
//   - 新 version 高于旧 version：替换记录，旧记录放进 SyncReport.Replaced。
//   - 新 version 低于旧 version：视为过期同步，忽略，放进 SyncReport.Stale。
//   - version 相等且 inputSchema 等价：不冲突，只合并 backend/runtime allow-list。
//   - version 相等但 inputSchema 不同：冲突。保留旧记录，不静默覆盖，
//     返回明确的 *Conflict 错误（同时出现在 SyncReport.Conflicts）。
//
// “inputSchema 等价”按 JSON 压缩后的字节比较，所以纯空白差异不算冲突；
// 字段顺序差异算不同（不重排、不做语义归一化）。
package mcpregistry

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// Record 是注册表中的一条工具记录。
type Record struct {
	// ToolName 是 MCP tools/list 返回的工具名。
	ToolName string `json:"toolName"`
	// InputSchema 原样保存 MCP inputSchema 的 JSON 字节，不重排、不丢字段。
	InputSchema json.RawMessage `json:"inputSchema"`
	// ServerID 标识工具来自哪个 MCP server。
	ServerID string `json:"serverId"`
	// BackendAllowList 是同步过该工具的 backend 集合；空表示不限制。
	BackendAllowList []string `json:"backendAllowList,omitempty"`
	// RuntimeAllowList 是同步过该工具的 runtime 集合；空表示不限制。
	RuntimeAllowList []string `json:"runtimeAllowList,omitempty"`
	// Version 是同步方声明的工具版本，用 CompareVersions 比较。
	Version string `json:"version"`
}

// Tool 是 tools/list 中的一个工具，对应一次同步输入。
type Tool struct {
	Name        string          `json:"name"`
	InputSchema json.RawMessage `json:"inputSchema"`
	Version     string          `json:"version"`
}

// Batch 是一次来自某个 (serverId, backend, runtime) 的批量 upsert 输入。
type Batch struct {
	ServerID string `json:"serverId"`
	Backend  string `json:"backend"`
	Runtime  string `json:"runtime"`
	Tools    []Tool `json:"tools"`
}

// Replacement 记录一次版本替换：旧版本被新版本取代。
type Replacement struct {
	Old Record
	New Record
}

// Conflict 表示同一 (serverId, toolName) 在相同 version 下出现了不同的
// inputSchema。旧记录被保留，新 schema 不生效。
type Conflict struct {
	ServerID       string
	ToolName       string
	Version        string
	Existing       Record
	IncomingSchema json.RawMessage
}

// Error 让 Conflict 可以直接参与 errors.Join；错误文本写明工具、server、
// 版本与“保留旧记录”的处理结果。
func (c Conflict) Error() string {
	return fmt.Sprintf(
		"mcpregistry: inputSchema conflict for tool %q from server %q at version %q: same version has different schema; keeping existing record, incoming schema not applied",
		c.ToolName, c.ServerID, c.Version)
}

// SyncReport 汇总一次 Sync 的结果。所有切片顺序稳定（按输入顺序或
// 已排序记录返回），便于测试和日志比对。
type SyncReport struct {
	// Added 是新插入的记录。
	Added []Record
	// Replaced 是版本升级被替换的旧/新记录对。
	Replaced []Replacement
	// Kept 是 version 与 schema 都相同、仅可能合并了 allow-list 的记录。
	Kept []Record
	// Stale 是 version 低于现有记录、被忽略的输入（返回现有记录）。
	Stale []Record
	// Conflicts 是等版本不同 schema 的冲突项。
	Conflicts []Conflict
}

// entryKey 是注册表主键。
type entryKey struct {
	serverID string
	toolName string
}

// Registry 是并发安全的工具注册表；所有读写都受内部锁保护。
type Registry struct {
	mu      sync.RWMutex
	store   Store
	records map[entryKey]Record
}

// New 从 store 载入记录并构造注册表。store 为 nil 时只做纯内存注册表，
// 不会持久化。载入时同一主键出现重复记录会报错，避免静默丢数据。
func New(store Store) (*Registry, error) {
	r := &Registry{store: store, records: make(map[entryKey]Record)}
	if store == nil {
		return r, nil
	}
	records, err := store.Load()
	if err != nil {
		return nil, fmt.Errorf("mcpregistry: load store: %w", err)
	}
	for _, rec := range records {
		if rec.ServerID == "" || rec.ToolName == "" {
			return nil, fmt.Errorf("mcpregistry: stored record has empty serverId or toolName: %+v", rec)
		}
		if !json.Valid(rec.InputSchema) {
			return nil, fmt.Errorf("mcpregistry: stored record %q from server %q has invalid inputSchema JSON", rec.ToolName, rec.ServerID)
		}
		key := entryKey{serverID: rec.ServerID, toolName: rec.ToolName}
		if _, dup := r.records[key]; dup {
			return nil, fmt.Errorf("mcpregistry: duplicate stored record for tool %q from server %q", rec.ToolName, rec.ServerID)
		}
		r.records[key] = cloneRecord(rec)
	}
	return r, nil
}

// Sync 按批次批量 upsert 工具，返回合并报告。
//
// 冲突（等版本不同 schema）不会阻止同批其它工具写入：冲突项保留旧记录，
// 其余项照常应用，最后把所有冲突与输入/持久化错误用 errors.Join 返回。
// 只要本批有实际变更且配置了 store，就会整表保存一次。
func (r *Registry) Sync(batches ...Batch) (SyncReport, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	var report SyncReport
	var errs []error
	changed := false

	for _, batch := range batches {
		if batch.ServerID == "" {
			errs = append(errs, errors.New("mcpregistry: batch is missing serverId"))
			continue
		}
		for _, tool := range batch.Tools {
			if tool.Name == "" {
				errs = append(errs, fmt.Errorf("mcpregistry: tool with empty name from server %q ignored", batch.ServerID))
				continue
			}
			if len(tool.InputSchema) == 0 || !json.Valid(tool.InputSchema) {
				errs = append(errs, fmt.Errorf("mcpregistry: tool %q from server %q has invalid or empty inputSchema; skipped", tool.Name, batch.ServerID))
				continue
			}

			key := entryKey{serverID: batch.ServerID, toolName: tool.Name}
			backends := normalizeList(batch.Backend)
			runtimes := normalizeList(batch.Runtime)
			existing, ok := r.records[key]
			if !ok {
				rec := Record{
					ToolName:         tool.Name,
					InputSchema:      cloneRaw(tool.InputSchema),
					ServerID:         batch.ServerID,
					BackendAllowList: backends,
					RuntimeAllowList: runtimes,
					Version:          tool.Version,
				}
				r.records[key] = rec
				report.Added = append(report.Added, cloneRecord(rec))
				changed = true
				continue
			}

			switch cmp := CompareVersions(tool.Version, existing.Version); {
			case cmp > 0:
				rec := Record{
					ToolName:         tool.Name,
					InputSchema:      cloneRaw(tool.InputSchema),
					ServerID:         batch.ServerID,
					BackendAllowList: unionList(existing.BackendAllowList, backends...),
					RuntimeAllowList: unionList(existing.RuntimeAllowList, runtimes...),
					Version:          tool.Version,
				}
				r.records[key] = rec
				report.Replaced = append(report.Replaced, Replacement{
					Old: cloneRecord(existing),
					New: cloneRecord(rec),
				})
				changed = true
			case cmp < 0:
				// 过期同步：保留较新记录，不报错，但报告里可见。
				report.Stale = append(report.Stale, cloneRecord(existing))
			default:
				if schemasEqual(existing.InputSchema, tool.InputSchema) {
					mergedBackends := unionList(existing.BackendAllowList, backends...)
					mergedRuntimes := unionList(existing.RuntimeAllowList, runtimes...)
					if !equalStrings(mergedBackends, existing.BackendAllowList) || !equalStrings(mergedRuntimes, existing.RuntimeAllowList) {
						existing.BackendAllowList = mergedBackends
						existing.RuntimeAllowList = mergedRuntimes
						r.records[key] = existing
						changed = true
					}
					report.Kept = append(report.Kept, cloneRecord(existing))
					continue
				}
				conflict := Conflict{
					ServerID:       batch.ServerID,
					ToolName:       tool.Name,
					Version:        tool.Version,
					Existing:       cloneRecord(existing),
					IncomingSchema: cloneRaw(tool.InputSchema),
				}
				report.Conflicts = append(report.Conflicts, conflict)
				errs = append(errs, conflict)
			}
		}
	}

	if changed && r.store != nil {
		if err := r.store.Save(r.snapshotLocked()); err != nil {
			errs = append(errs, fmt.Errorf("mcpregistry: persist: %w", err))
		}
	}
	return report, errors.Join(errs...)
}

// Get 按 (serverId, toolName) 精确查询一条记录。
func (r *Registry) Get(serverID, toolName string) (Record, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	rec, ok := r.records[entryKey{serverID: serverID, toolName: toolName}]
	if !ok {
		return Record{}, false
	}
	return cloneRecord(rec), true
}

// ListServer 返回某个 MCP server 下全部工具，按工具名排序。
func (r *Registry) ListServer(serverID string) []Record {
	r.mu.RLock()
	defer r.mu.RUnlock()
	var out []Record
	for key, rec := range r.records {
		if key.serverID == serverID {
			out = append(out, cloneRecord(rec))
		}
	}
	sortRecords(out)
	return out
}

// Filter 按 backend/runtime 过滤记录；参数为空表示该维度不约束。
// 记录的 allow-list 为空视为不限制，非空则必须包含给定值。
func (r *Registry) Filter(backend, runtime string) []Record {
	r.mu.RLock()
	defer r.mu.RUnlock()
	var out []Record
	for _, rec := range r.records {
		if backend != "" && len(rec.BackendAllowList) > 0 && !containsString(rec.BackendAllowList, backend) {
			continue
		}
		if runtime != "" && len(rec.RuntimeAllowList) > 0 && !containsString(rec.RuntimeAllowList, runtime) {
			continue
		}
		out = append(out, cloneRecord(rec))
	}
	sortRecords(out)
	return out
}

// List 返回全部记录，按 (serverId, toolName) 排序。
func (r *Registry) List() []Record {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]Record, 0, len(r.records))
	for _, rec := range r.records {
		out = append(out, cloneRecord(rec))
	}
	sortRecords(out)
	return out
}

// Len 返回记录条数。
func (r *Registry) Len() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return len(r.records)
}

// snapshotLocked 生成可持久化的排序快照；调用方须持锁。
func (r *Registry) snapshotLocked() []Record {
	out := make([]Record, 0, len(r.records))
	for _, rec := range r.records {
		out = append(out, cloneRecord(rec))
	}
	sortRecords(out)
	return out
}

// CompareVersions 比较两个版本号，返回 -1/0/1。
//
// 若两侧都是点分纯数字（如 "1"、"1.10.2"），按数字逐段比较，
// 缺段视为 0，然后段数少者更小（"1" < "1.0"）。否则按字符串字典序比较。
// 该规则完全确定，不依赖外部 semver 库。
func CompareVersions(a, b string) int {
	a = strings.TrimSpace(a)
	b = strings.TrimSpace(b)
	if a == b {
		return 0
	}
	as := strings.Split(a, ".")
	bs := strings.Split(b, ".")
	if allNumericParts(as) && allNumericParts(bs) {
		n := len(as)
		if len(bs) > n {
			n = len(bs)
		}
		for i := 0; i < n; i++ {
			var ap, bp string
			if i < len(as) {
				ap = as[i]
			}
			if i < len(bs) {
				bp = bs[i]
			}
			av, errA := strconv.ParseUint(ap, 10, 64)
			bv, errB := strconv.ParseUint(bp, 10, 64)
			if errA != nil || errB != nil {
				// 数字溢出等罕见情况退回字典序，保证确定。
				return strings.Compare(a, b)
			}
			if av < bv {
				return -1
			}
			if av > bv {
				return 1
			}
		}
		return strings.Compare(a, b)
	}
	return strings.Compare(a, b)
}

func allNumericParts(parts []string) bool {
	if len(parts) == 0 {
		return false
	}
	for _, p := range parts {
		if p == "" {
			return false
		}
		for i := 0; i < len(p); i++ {
			if p[i] < '0' || p[i] > '9' {
				return false
			}
		}
	}
	return true
}

// schemasEqual 判断两份 inputSchema 是否等价：先比原始字节，再比 JSON
// 压缩后的字节（忽略纯空白差异）。压缩失败时按字节不等处理。
func schemasEqual(a, b json.RawMessage) bool {
	if bytes.Equal(a, b) {
		return true
	}
	var ca, cb bytes.Buffer
	if err := json.Compact(&ca, a); err != nil {
		return false
	}
	if err := json.Compact(&cb, b); err != nil {
		return false
	}
	return bytes.Equal(ca.Bytes(), cb.Bytes())
}

// normalizeList 把单个非空值变成排序去重后的切片；空值返回 nil。
func normalizeList(v string) []string {
	if v == "" {
		return nil
	}
	return []string{v}
}

// unionList 合并并排序去重。
func unionList(base []string, extra ...string) []string {
	if len(extra) == 0 {
		return cloneStrings(base)
	}
	seen := make(map[string]bool, len(base)+len(extra))
	out := make([]string, 0, len(base)+len(extra))
	for _, v := range append(cloneStrings(base), extra...) {
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	sort.Strings(out)
	if len(out) == 0 {
		return nil
	}
	return out
}

func containsString(list []string, v string) bool {
	for _, item := range list {
		if item == v {
			return true
		}
	}
	return false
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func cloneStrings(in []string) []string {
	if in == nil {
		return nil
	}
	out := make([]string, len(in))
	copy(out, in)
	return out
}

func cloneRaw(in json.RawMessage) json.RawMessage {
	if in == nil {
		return nil
	}
	out := make(json.RawMessage, len(in))
	copy(out, in)
	return out
}

func cloneRecord(rec Record) Record {
	rec.InputSchema = cloneRaw(rec.InputSchema)
	rec.BackendAllowList = cloneStrings(rec.BackendAllowList)
	rec.RuntimeAllowList = cloneStrings(rec.RuntimeAllowList)
	return rec
}

func sortRecords(records []Record) {
	sort.Slice(records, func(i, j int) bool {
		if records[i].ServerID != records[j].ServerID {
			return records[i].ServerID < records[j].ServerID
		}
		return records[i].ToolName < records[j].ToolName
	})
}
