package dash

// Provider status discovery（plug-ui lane，冻结契约）：
// 每 provider 一份 status JSON，由该 provider 的 onboard/bootstrap 侧写入；
// dash 只读地扫描目录并聚合，不新开端点、不依赖任何编译期 provider 名单。
// 目录里出现新文件 → 新卡片/新池区自动出现；文件删除（offboard）→ 自动消失。
//
// 目录约定：<dir>/<provider>.json，内容即冻结契约：
// {provider, kind: resident|leased, updated_at,
//  backends:[{name, state, health_ok, load, mem_pct, sessions:{active,max},
//             lease:{role,remaining_s,expires_at}|null,
//             balance:{amount,currency,runway_h}|null, region, size, instance_id}],
//  events:[{ts,event,backend,detail}]}

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// ProviderSessions 是契约里的 sessions:{active,max}。
type ProviderSessions struct {
	Active int64 `json:"active"`
	Max    int   `json:"max"`
}

// ProviderLease 是契约里 leased backend 的 lease 对象（resident 为 null）。
type ProviderLease struct {
	Role       string `json:"role,omitempty"`
	RemainingS int64  `json:"remaining_s,omitempty"`
	ExpiresAt  int64  `json:"expires_at,omitempty"`
}

// ProviderBalance 是契约里 resident backend 的 balance 对象（leased 为 null）。
type ProviderBalance struct {
	Amount   float64 `json:"amount"`
	Currency string  `json:"currency,omitempty"`
	RunwayH  float64 `json:"runway_h,omitempty"`
}

// ProviderBackendStatus 是契约里 backends[] 的一项。
// Priority 是契约外可选扩展：文件写了才参与卡片排序，未写时回退到
// backends.json 里同名后端的 priority，再回退 0。
type ProviderBackendStatus struct {
	Name       string           `json:"name"`
	State      string           `json:"state,omitempty"` // healthy|draining|degraded|offline
	HealthOK   bool             `json:"health_ok"`
	Load       float64          `json:"load,omitempty"`
	MemPct     float64          `json:"mem_pct,omitempty"`
	Sessions   ProviderSessions `json:"sessions,omitempty"`
	Lease      *ProviderLease   `json:"lease,omitempty"`
	Balance    *ProviderBalance `json:"balance,omitempty"`
	Region     string           `json:"region,omitempty"`
	Size       string           `json:"size,omitempty"`
	InstanceID string           `json:"instance_id,omitempty"`
	Priority   int              `json:"priority,omitempty"`
}

// ProviderEvent 是契约里 events[] 的一项（生命周期事件）。
type ProviderEvent struct {
	TS      int64  `json:"ts"`
	Event   string `json:"event"`
	Backend string `json:"backend,omitempty"`
	Detail  string `json:"detail,omitempty"`
}

// ProviderStatus 是契约里的整份 status JSON（每 provider 一份）。
type ProviderStatus struct {
	Provider  string                  `json:"provider"`
	Kind      string                  `json:"kind,omitempty"` // resident|leased
	UpdatedAt int64                   `json:"updated_at,omitempty"`
	Backends  []ProviderBackendStatus `json:"backends"`
	Events    []ProviderEvent         `json:"events,omitempty"`

	// Path 是源文件路径，仅供池区展示与排查，不属于契约字段。
	Path string `json:"path,omitempty"`
}

// defaultProviderStatusDir 返回 discovery 目录：环境变量优先，
// 否则 ~/.config/bridge/provider-status.d。空 HOME 时返回空字符串（不发现）。
func defaultProviderStatusDir() string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_PROVIDER_STATUS_DIR")); v != "" {
		return v
	}
	h, err := os.UserHomeDir()
	if err != nil || h == "" {
		return ""
	}
	return filepath.Join(h, ".config", "bridge", "provider-status.d")
}

// providerStatusDirOf 解析 Config 里的目录；未配置时走默认目录。
func (c *Collector) providerStatusDirOf() string {
	if c != nil && strings.TrimSpace(c.cfg.ProviderStatusDir) != "" {
		return c.cfg.ProviderStatusDir
	}
	return defaultProviderStatusDir()
}

// loadProviderStatuses 扫描 dir 下的 *.json 并解析。目录缺失/文件损坏都只是
// “少发现一个 provider”，绝不报错阻塞面板；返回顺序按文件名稳定排序。
func loadProviderStatuses(dir string) []ProviderStatus {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return nil
	}
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	names := make([]string, 0, len(ents))
	for _, e := range ents {
		if e.IsDir() {
			continue
		}
		if strings.EqualFold(filepath.Ext(e.Name()), ".json") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	var out []ProviderStatus
	for _, name := range names {
		path := filepath.Join(dir, name)
		raw, err := os.ReadFile(path)
		if err != nil || len(strings.TrimSpace(string(raw))) == 0 {
			continue
		}
		var st ProviderStatus
		if err := json.Unmarshal(raw, &st); err != nil {
			continue
		}
		st.Provider = strings.TrimSpace(st.Provider)
		if st.Provider == "" {
			st.Provider = strings.TrimSuffix(name, filepath.Ext(name))
		}
		st.Kind = normalizeProviderKind(st.Kind, st.Backends)
		st.Path = path
		for i := range st.Backends {
			st.Backends[i].Name = strings.TrimSpace(st.Backends[i].Name)
			st.Backends[i].State = strings.ToLower(strings.TrimSpace(st.Backends[i].State))
		}
		out = append(out, st)
	}
	return out
}

// normalizeProviderKind 把 kind 归一到 resident|leased；契约字段缺失时按
// backend 是否带 lease 对象推断（带 lease = leased，否则 resident）。
func normalizeProviderKind(kind string, backends []ProviderBackendStatus) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "resident":
		return "resident"
	case "leased":
		return "leased"
	}
	for _, b := range backends {
		if b.Lease != nil {
			return "leased"
		}
	}
	return "resident"
}

// cloneProviderStatuses 深拷贝（含 lease/balance 指针），避免调用方改写缓存。
func cloneProviderStatuses(in []ProviderStatus) []ProviderStatus {
	if in == nil {
		return nil
	}
	out := make([]ProviderStatus, len(in))
	for i, st := range in {
		cp := st
		cp.Backends = make([]ProviderBackendStatus, len(st.Backends))
		for j, b := range st.Backends {
			nb := b
			if b.Lease != nil {
				l := *b.Lease
				nb.Lease = &l
			}
			if b.Balance != nil {
				bl := *b.Balance
				nb.Balance = &bl
			}
			cp.Backends[j] = nb
		}
		cp.Events = append([]ProviderEvent(nil), st.Events...)
		out[i] = cp
	}
	return out
}

// providerPriorityOf 给一张 discovery 卡片定 priority：status 文件自带优先，
// 其次 backends.json 同名后端，最后 0。
func providerPriorityOf(b ProviderBackendStatus, byName map[string]int) int {
	if b.Priority != 0 {
		return b.Priority
	}
	return byName[b.Name]
}

// providerCards 把 discovery 状态展开成通用动态卡片（Kind="provider"）。
// 排序：priority 降序、健康优先、名字升序（稳定）。
func providerCards(statuses []ProviderStatus, priorityByName map[string]int, now time.Time) []Backend {
	var cards []Backend
	nowUnix := now.Unix()
	for _, st := range statuses {
		for _, b := range st.Backends {
			if b.Name == "" {
				continue
			}
			card := Backend{
				Name:         b.Name,
				Kind:         "provider",
				Provider:     st.Provider,
				ProviderKind: st.Kind,
				Priority:     providerPriorityOf(b, priorityByName),
				OK:           b.HealthOK,
				Load1:        b.Load,
				MemPct:       b.MemPct,
				Sessions:     b.Sessions.Active,
				MaxSessions:  b.Sessions.Max,
				Status:       b.State,
				Region:       b.Region,
				Size:         b.Size,
				InstanceID:   b.InstanceID,
			}
			switch b.State {
			case "healthy":
				card.State = "online"
			case "draining":
				card.State = "draining"
				card.StateText = "执行端排空中（不再接新会话）"
				card.Draining = true
			case "degraded":
				card.State = "degraded"
				card.StateText = "执行端降级"
				card.Degraded = true
			case "offline":
				card.State = "offline"
				card.StateText = "离线（provider 状态上报）"
			default:
				if b.HealthOK {
					card.State = "online"
				} else {
					card.State = "offline"
					card.StateText = "离线（provider 状态上报）"
				}
			}
			if !b.HealthOK && card.StateText == "" {
				card.StateText = "健康检查未通过（provider 状态上报）"
			}
			if b.Lease != nil {
				card.Role = b.Lease.Role
				card.RoleBadge = providerRoleBadge(b.Lease.Role, card.Draining, b.State)
				card.ExpiresAt = b.Lease.ExpiresAt
				if b.Lease.ExpiresAt > 0 {
					card.RemainingS = b.Lease.ExpiresAt - nowUnix
				} else {
					card.RemainingS = b.Lease.RemainingS
				}
				card.Expired = b.Lease.ExpiresAt > 0 && b.Lease.ExpiresAt <= nowUnix
			}
			if b.Balance != nil {
				bal := *b.Balance
				card.Balance = &bal
			}
			cards = append(cards, card)
		}
	}
	sort.SliceStable(cards, func(i, j int) bool {
		if cards[i].Priority != cards[j].Priority {
			return cards[i].Priority > cards[j].Priority
		}
		if cards[i].OK != cards[j].OK {
			return cards[i].OK
		}
		return cards[i].Name < cards[j].Name
	})
	return cards
}

func providerRoleBadge(role string, draining bool, state string) string {
	if draining || state == "draining" {
		return "draining"
	}
	if r := strings.ToLower(strings.TrimSpace(role)); r != "" {
		return r
	}
	if state != "" {
		return state
	}
	return "unknown"
}

// providerNameSet 返回 discovery 覆盖到的 backend 名集合（供旧卡片让位）。
func providerNameSet(statuses []ProviderStatus) map[string]bool {
	out := map[string]bool{}
	for _, st := range statuses {
		for _, b := range st.Backends {
			if b.Name != "" {
				out[b.Name] = true
			}
		}
	}
	return out
}

// providerSupplySources 把 discovery 状态转成池区/居民区供给视图：
// leased → 池区源，resident → 居民区源。计数口径与文件租约源一致：
// serviceable = 非 offline 且 health_ok 的 backend 数。
func providerSupplySources(statuses []ProviderStatus) (leased, residents []SupplySource) {
	for _, st := range statuses {
		ss := SupplySource{
			Key:      st.Provider,
			Name:     st.Provider,
			Provider: st.Provider,
			Kind:     st.Kind,
			Path:     st.Path,
			State:    "observed",
			Updated:  st.UpdatedAt,
			Total:    len(st.Backends),
		}
		for _, b := range st.Backends {
			if b.State == "draining" {
				ss.Draining++
			}
			if b.HealthOK && b.State != "offline" {
				ss.Serviceable++
			}
		}
		if st.Kind == "resident" {
			residents = append(residents, ss)
		} else {
			leased = append(leased, ss)
		}
	}
	return leased, residents
}

// providerLeaseDetails 为 leased discovery backend 生成租约明细行（与
// 租约文件明细行同形，前端同一表格渲染，无需新列）。
func providerLeaseDetails(statuses []ProviderStatus) []LeaseDetail {
	var out []LeaseDetail
	for _, st := range statuses {
		if st.Kind == "resident" {
			continue
		}
		for _, b := range st.Backends {
			d := LeaseDetail{
				Source:   st.Provider,
				Backend:  b.Name,
				Status:   b.State,
				Draining: b.State == "draining",
				Degraded: b.State == "degraded",
				Updated:  st.UpdatedAt,
			}
			if b.Lease != nil {
				d.Role = b.Lease.Role
				d.ExpiresAt = b.Lease.ExpiresAt
			}
			out = append(out, d)
		}
	}
	return out
}

// knownProviderMaps 汇总日志解析需要的映射：backend→provider、
// provider→kind、provider 名单（按名字前缀推断用）。全部来自数据（discovery
// 状态 + 当前快照卡片），不含任何编译期 provider 名单。
func knownProviderMaps(statuses []ProviderStatus, cards []Backend) (byBackend, kindByProvider map[string]string, providers []string) {
	byBackend = map[string]string{}
	kindByProvider = map[string]string{}
	seen := map[string]bool{}
	add := func(p, kind string) {
		p = strings.ToLower(strings.TrimSpace(p))
		if p == "" || seen[p] {
			return
		}
		seen[p] = true
		providers = append(providers, p)
		if kind != "" {
			kindByProvider[p] = kind
		}
	}
	for _, st := range statuses {
		add(st.Provider, st.Kind)
		for _, b := range st.Backends {
			if b.Name != "" {
				byBackend[strings.ToLower(b.Name)] = strings.ToLower(st.Provider)
			}
		}
	}
	for _, c := range cards {
		if c.Provider != "" {
			add(c.Provider, c.ProviderKind)
			if c.Name != "" {
				byBackend[strings.ToLower(c.Name)] = strings.ToLower(c.Provider)
			}
		}
	}
	sort.Strings(providers)
	return byBackend, kindByProvider, providers
}
