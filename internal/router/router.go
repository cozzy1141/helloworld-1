// Package router 负责在后端之间做选择。
//
// 策略是「优先级 + 容量 + 能力」三段过滤，而不是简单轮询。
// 本仓库只保留一种挂载方式：执行端通过 relay 反向隧道挂载，
// 挂载即在线、掉线即空载，不做任何云主机启停/唤醒。
package router

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/stickland1101/bridge/internal/client"
)

// Logf 由调用方注入（shim 写自己的日志文件），默认丢弃，避免污染协议流。
var Logf = func(format string, a ...any) {}

// Config 是路由配置。
type Config struct {
	Backends      []client.Backend  `json:"backends"`
	HealthTTLS    int               `json:"health_ttl_s"`
	FallbackLocal bool              `json:"fallback_local"`
	LocalBin      string            `json:"local_bin"`    // 本地兜底时执行的二进制
	PathMap       map[string]string `json:"path_map"`     // 本地前缀 -> 远端前缀
	AutoPush      bool              `json:"auto_push"`    // 远端缺目录时自动推送
	SyncPiAuth    bool              `json:"sync_pi_auth"` // 会话前同步 pi 认证到远端
	// —— 资源准入（新执行端上报 health 资源字段后生效；旧执行端自动退回槽位）——
	RemoteReserveMB int64   `json:"remote_reserve_mb"` // 给执行端同机其他 workload 的余量
	MemSafety       float64 `json:"mem_safety"`        // 会话预算安全系数
	MaxLoadPerCPU   float64 `json:"max_load_per_cpu"`
}

// Request 是一次选路请求。EstMB 为 0 时退回旧的「只看槽位」行为。
type Request struct {
	NeedSession bool
	Agent       string
	EstMB       int64 // 该 agent 在执行端的预估常驻内存
	NeedRemote  bool  // agent 是否具备远端能力
}

type cached struct {
	h  client.Health
	at time.Time
}

// Router 持有后端列表与健康缓存。
type Router struct {
	cfg   Config
	mu    sync.Mutex
	cache map[string]cached
	// clients 按后端名复用 http.Client/Transport。旧实现每次健康探测都
	// client.New 新建一条 Transport：探测是无连接池的短请求，频繁新建
	// 会不断创建/丢弃空闲连接，既增加 TIME_WAIT 也让探测更慢。
	clients map[string]*client.Client
}

// resolveTokenFile 解析 token_file 的实际路径。
//
// backends.json 里的 token_file 通常写成宿主绝对路径（如
// /home/collin/.config/bridge/ecs.token）。当 bridge 被容器化、配置目录被挂载到
// 容器内另一路径（如 /home/bridge/.config/bridge）时，配置文件里的宿主绝对路径
// 在容器内不存在，读不到密钥 → HMAC 签名用空密钥 → 需要签名的 /v1/sysinfo 等接口
// 返回 401，而免签的 /v1/health 仍报在线，面板呈现「在线 + 401」的自相矛盾状态。
//
// 解析优先级（改动对宿主零影响，纯增量回退）：
//  1. 原路径可用 → 原样返回（宿主部署行为完全不变）；
//  2. ~ 开头 → 按 HOME 展开后再判断；
//  3. 原路径不可用且为绝对路径 → 回退到「配置文件所在目录 / 同名文件」，
//     这正是容器挂载后密钥文件实际所在的位置；
//  4. 仍不可用 → 返回原路径（保持原有报错/降级行为）。
func resolveTokenFile(configPath, tokenFile string) string {
	if tokenFile == "" {
		return ""
	}
	if _, err := os.Stat(tokenFile); err == nil {
		return tokenFile
	}
	// ~ 展开（相对当前 HOME）。
	if strings.HasPrefix(tokenFile, "~/") || tokenFile == "~" {
		if home, err := os.UserHomeDir(); err == nil {
			expanded := filepath.Join(home, strings.TrimPrefix(tokenFile, "~/"))
			if _, err := os.Stat(expanded); err == nil {
				return expanded
			}
		}
	}
	// 容器回退：配置文件同目录下的同名文件。
	if filepath.IsAbs(tokenFile) && configPath != "" {
		candidate := filepath.Join(filepath.Dir(configPath), filepath.Base(tokenFile))
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return tokenFile
}

// Load 从文件加载配置；支持 token_env 间接引用，避免密钥落盘。
func Load(path string) (*Router, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, err
	}
	for i := range cfg.Backends {
		b := &cfg.Backends[i]
		if b.Token == "" && b.TokenEnv != "" {
			b.Token = os.Getenv(b.TokenEnv)
		}
		if b.Token == "" && b.TokenFile != "" {
			b.TokenFile = resolveTokenFile(path, b.TokenFile)
			if raw, err := os.ReadFile(b.TokenFile); err == nil {
				b.Token = strings.TrimSpace(string(raw))
			}
		}
		if b.Priority == 0 {
			b.Priority = 10
		}
		if b.MaxConcurrent <= 0 {
			b.MaxConcurrent = 4
		}
	}
	if cfg.HealthTTLS <= 0 {
		cfg.HealthTTLS = 30
	}
	if cfg.RemoteReserveMB <= 0 {
		cfg.RemoteReserveMB = 512
	}
	if cfg.MemSafety < 1 {
		cfg.MemSafety = 1.3
	}
	if cfg.MaxLoadPerCPU <= 0 {
		cfg.MaxLoadPerCPU = 1.0
	}
	if cfg.LocalBin == "" {
		cfg.LocalBin = "/usr/local/bin/pi"
	}
	return &Router{cfg: cfg, cache: map[string]cached{}}, nil
}

// Config 返回只读配置副本。
func (r *Router) Config() Config { return r.cfg }

// ordered 返回按优先级降序排列的后端。
func (r *Router) ordered() []client.Backend {
	bs := append([]client.Backend(nil), r.cfg.Backends...)
	sort.SliceStable(bs, func(i, j int) bool { return bs[i].Priority > bs[j].Priority })
	return bs
}

// healthy 返回后端可用性，带 TTL 缓存，避免每个会话都打一次健康检查。
func (r *Router) healthy(ctx context.Context, b client.Backend) (client.Health, bool) {
	if b.Local {
		return client.Health{OK: true, Name: b.Name, Session: true, MaxJobs: b.MaxConcurrent}, true
	}
	r.mu.Lock()
	if c, ok := r.cache[b.Name]; ok && time.Since(c.at) < time.Duration(r.cfg.HealthTTLS)*time.Second {
		r.mu.Unlock()
		return c.h, c.h.OK
	}
	r.mu.Unlock()

	hctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	h := r.clientFor(b).Health(hctx)
	r.mu.Lock()
	// 断联即时感知：失败不缓存，下一次探测必定重来。
	// 这样执行端掉线后，最多一个探测周期就会被判空载并回落本地，
	// 不会因缓存了失败/成功状态而把会话继续压给已断联的挂载。
	if h.OK {
		r.cache[b.Name] = cached{h: h, at: time.Now()}
	} else {
		delete(r.cache, b.Name)
	}
	r.mu.Unlock()
	return h, h.OK
}

// clientFor 返回后端复用的 HTTP 客户端（懒初始化，兼容零值 Router）。
func (r *Router) clientFor(b client.Backend) *client.Client {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.clients == nil {
		r.clients = make(map[string]*client.Client)
	}
	if c := r.clients[b.Name]; c != nil {
		return c
	}
	c := client.New(b)
	r.clients[b.Name] = c
	return c
}

// capacity 返回用于容量判断的（已用, 上限）。
//
// 会话看 sessions/max_sessions：执行端把长驻会话与一次性任务分开计槽后，
// 4 个空闲 pi 会话不会再被判成「4/4 饱和」而把新会话赶回本机。
// 旧版本执行端不报这两项，退回 jobs 口径，行为不变。
func capacity(h client.Health, needSession bool) (int64, int) {
	if needSession && h.MaxSessions > 0 {
		return h.Sessions, h.MaxSessions
	}
	return h.Active, h.MaxJobs
}

func saturated(h client.Health, needSession bool) bool {
	active, limit := capacity(h, needSession)
	return limit > 0 && active >= int64(limit)
}

// Pick 选出第一个可用后端（旧接口，等价于 EstMB=0 的 PickFor）。
func (r *Router) Pick(ctx context.Context, needSession bool) (client.Backend, client.Health, error) {
	return r.PickFor(ctx, Request{NeedSession: needSession})
}

// PickFor 选出第一个可用后端；EstMB>0 时额外做内存/负载准入。
func (r *Router) PickFor(ctx context.Context, req Request) (client.Backend, client.Health, error) {
	cands := r.CandidatesFor(ctx, req)
	if len(cands) > 0 {
		b := cands[0]
		h, _ := r.healthy(ctx, b)
		return b, h, nil
	}
	if r.cfg.FallbackLocal {
		for _, b := range r.ordered() {
			if b.Local {
				return b, client.Health{OK: true, Name: b.Name}, nil
			}
		}
	}
	return client.Backend{}, client.Health{}, client.ErrNoBackend
}

// Candidates 返回按优先级排序的可用后端列表（旧接口）。
func (r *Router) Candidates(ctx context.Context, needSession bool) []client.Backend {
	return r.CandidatesFor(ctx, Request{NeedSession: needSession})
}

type probeResult struct {
	h  client.Health
	ok bool
}

// probeAll 并发探测一批后端。健康探测是纯网络等待，串行时 3 个黑洞后端
// 会把一次路由决策拖到 3×4s；shim 还会紧接着调用 QueuedCandidatesFor，
// 再串行重复一遍。结果按输入下标返回，调用方不再二次探测失败后端。
func (r *Router) probeAll(ctx context.Context, bs []client.Backend) []probeResult {
	out := make([]probeResult, len(bs))
	var wg sync.WaitGroup
	for i := range bs {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			h, ok := r.healthy(ctx, bs[i])
			out[i] = probeResult{h: h, ok: ok}
		}()
	}
	wg.Wait()
	return out
}

// CandidatesFor 返回可用后端。EstMB>0 时按「余量/负载/优先级」排序，
// 并在内存不足时跳过该后端；旧执行端没有资源字段，行为与原来一致。
func (r *Router) CandidatesFor(ctx context.Context, req Request) []client.Backend {
	type scored struct {
		b     client.Backend
		score float64
	}
	var eligible []client.Backend
	for _, b := range r.ordered() {
		if req.NeedSession && !b.Session {
			continue
		}
		if !req.NeedSession && !b.Exec {
			continue
		}
		eligible = append(eligible, b)
	}
	probes := r.probeAll(ctx, eligible)
	var out []scored
	for i, b := range eligible {
		h, ok := probes[i].h, probes[i].ok
		// 只有“探测成功但已饱和”才立刻重探一次：容量可能在探测后释放。
		// 先前失败的后端不重探，否则串行第二遍会把并发探测省下的时间又赔回去。
		if ok && saturated(h, req.NeedSession) {
			r.Invalidate(b.Name)
			h, ok = r.healthy(ctx, b)
		}
		if !ok || saturated(h, req.NeedSession) {
			continue
		}
		if !r.resourceFits(h, req) {
			continue
		}
		out = append(out, scored{b: b, score: r.score(b, h, req)})
	}
	if req.EstMB > 0 {
		sort.SliceStable(out, func(i, j int) bool { return out[i].score > out[j].score })
	}
	bs := make([]client.Backend, 0, len(out))
	for _, x := range out {
		bs = append(bs, x.b)
	}
	return bs
}

// resourceFits 判断执行端能否立即接一个 EstMB 的会话。
//
// host 与 cgroup 两本账分开：MemAvailable 里留 RemoteReserveMB 给同机其他
// workload；cgroup 的 high/max 是硬约束，只留 64MB 启动抖动。
func (r *Router) resourceFits(h client.Health, req Request) bool {
	if req.EstMB <= 0 || !hasResource(h) {
		return true
	}
	reserve := r.cfg.RemoteReserveMB
	if reserve <= 0 {
		reserve = 512
	}
	safety := r.cfg.MemSafety
	if safety < 1 {
		safety = 1.3
	}
	maxLoad := r.cfg.MaxLoadPerCPU
	if maxLoad <= 0 {
		maxLoad = 1.0
	}
	host, cg := h.MemAvailMB, int64(0)
	switch {
	case h.MemHighMB > 0:
		cg = h.MemHighMB - h.MemWorkingMB
	case h.MemMaxMB > 0:
		cg = h.MemMaxMB - h.MemWorkingMB
	}
	need := int64(float64(req.EstMB) * safety)
	if host > 0 && host-reserve < need {
		return false
	}
	if cg > 0 && cg-64 < need {
		return false
	}
	if h.CPU > 0 && h.Load1 > float64(h.CPU)*maxLoad {
		return false
	}
	if h.PressureFull10 > 15 {
		return false
	}
	return true
}

func hasResource(h client.Health) bool {
	return h.MemTotalMB > 0 || h.MemAvailMB > 0 || h.MemHighMB > 0 || h.MemMaxMB > 0
}

// Saturated 暴露槽位判定，供 preflight 生成“为什么没选它”的原因。
func (r *Router) Saturated(h client.Health, needSession bool) bool {
	return saturated(h, needSession)
}

// ResourceFits 暴露内存/负载准入，供 preflight 与选路共用同一套阈值。
func (r *Router) ResourceFits(h client.Health, req Request) bool {
	return r.resourceFits(h, req)
}

// ScoreFor 暴露候选打分，供 preflight 在有 EstMB 时按余量/负载排序。
func (r *Router) ScoreFor(b client.Backend, h client.Health, req Request) float64 {
	return r.score(b, h, req)
}

func (r *Router) score(b client.Backend, h client.Health, req Request) float64 {
	reserve := r.cfg.RemoteReserveMB
	if reserve <= 0 {
		reserve = 512
	}
	maxLoad := r.cfg.MaxLoadPerCPU
	if maxLoad <= 0 {
		maxLoad = 1.0
	}
	host, cg := h.MemAvailMB, int64(0)
	switch {
	case h.MemHighMB > 0:
		cg = h.MemHighMB - h.MemWorkingMB
	case h.MemMaxMB > 0:
		cg = h.MemMaxMB - h.MemWorkingMB
	}
	usable := int64(0)
	if host > 0 {
		usable = host - reserve
	}
	if cg > 0 && (usable <= 0 || cg-64 < usable) {
		usable = cg - 64
	}
	ratio := 0.0
	if req.EstMB > 0 && usable > 0 {
		ratio = float64(usable) / float64(req.EstMB)
	}
	load := 0.0
	if h.CPU > 0 {
		load = h.Load1 / float64(h.CPU)
	}
	return ratio - 10*load + float64(b.Priority)/1000
}

// QueuedCandidates 返回健康但已饱和的远端后端（旧接口）。
func (r *Router) QueuedCandidates(ctx context.Context, needSession bool) []client.Backend {
	return r.QueuedCandidatesFor(ctx, Request{NeedSession: needSession})
}

// QueuedCandidatesFor 返回健康但槽位已满的远端后端。
// 内存已经不够的不要排队：排队等到槽位也不会变出内存。
func (r *Router) QueuedCandidatesFor(ctx context.Context, req Request) []client.Backend {
	var eligible []client.Backend
	for _, b := range r.ordered() {
		if b.Local {
			continue
		}
		if req.NeedSession && !b.Session {
			continue
		}
		if !req.NeedSession && !b.Exec {
			continue
		}
		eligible = append(eligible, b)
	}
	probes := r.probeAll(ctx, eligible)
	var out []client.Backend
	for i, b := range eligible {
		h, ok := probes[i].h, probes[i].ok
		if !ok {
			continue // 不健康的不排队：排队也轮不到它
		}
		if saturated(h, req.NeedSession) && r.resourceFits(h, req) {
			out = append(out, b)
		}
	}
	return out
}

// Row 是状态表的一行（后端 + 最新健康快照）。
type Row struct {
	Backend client.Backend
	Health  client.Health
	OK      bool
}

// All 返回全部后端（含不可用），用于状态展示。
func (r *Router) All(ctx context.Context) []Row {
	bs := r.ordered()
	probes := r.probeAll(ctx, bs)
	out := make([]Row, 0, len(bs))
	for i, b := range bs {
		out = append(out, Row{Backend: b, Health: probes[i].h, OK: probes[i].ok})
	}
	return out
}

// Cached 返回最近一次成功探测到的健康快照（不发起探测）。
// Candidates 刚返回的后端一定有；shim 用它读取后端声明的能力。
func (r *Router) Cached(name string) (client.Health, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	c, ok := r.cache[name]
	return c.h, ok
}

// Invalidate 清掉某个后端的健康缓存，用于失败后立刻重探。
func (r *Router) Invalidate(name string) {
	r.mu.Lock()
	delete(r.cache, name)
	r.mu.Unlock()
}
