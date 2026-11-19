// Package router 负责在后端之间做选择。
//
// 策略是「优先级 + 容量 + 能力」三段过滤，而不是简单轮询：
// 免费 HF Space 的算力最划算但会休眠，ECS 稳定但要钱，
// 所以默认让 HF 排第一，健康探测失败才降级。
package router

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/stickland1101/bridge/internal/client"
)

// Logf 由调用方注入（shim 写自己的日志文件），默认丢弃，避免污染协议流。
var Logf = func(format string, a ...any) {}

// wakeCooldown 防止探测失败时把唤醒命令打成风暴：
// 一个后端的唤醒过程可能持续 1~3 分钟，期间每次健康探测都会失败。
const wakeCooldown = 90 * time.Second

// Config 是路由配置。
type Config struct {
	Backends      []client.Backend `json:"backends"`
	HealthTTLS    int              `json:"health_ttl_s"`
	FallbackLocal bool              `json:"fallback_local"`
	LocalBin      string            `json:"local_bin"` // 本地兜底时执行的二进制
	PathMap       map[string]string `json:"path_map"`  // 本地前缀 -> 远端前缀
	AutoPush      bool              `json:"auto_push"`    // 远端缺目录时自动推送
	SyncPiAuth    bool              `json:"sync_pi_auth"` // 会话前同步 pi 认证到远端
}

type cached struct {
	h  client.Health
	at time.Time
}

// Router 持有后端列表与健康缓存。
type Router struct {
	cfg    Config
	mu     sync.Mutex
	cache  map[string]cached
	waking map[string]time.Time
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
	if cfg.LocalBin == "" {
		cfg.LocalBin = "/usr/local/bin/pi"
	}
	return &Router{cfg: cfg, cache: map[string]cached{}, waking: map[string]time.Time{}}, nil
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
	h := client.New(b).Health(hctx)
	r.mu.Lock()
	r.cache[b.Name] = cached{h: h, at: time.Now()}
	r.mu.Unlock()
	// 探测失败且配了唤醒命令：后台拉起来，不阻塞本次请求。
	// 免费/按量后端（Render 免费实例、停机 ECS）冷启动要几十秒，
	// 同步等只会把首个请求拖死；先让别的后端顶上，下次探测自然命中。
	if !h.OK && b.WakeCmd != "" {
		r.maybeWake(b)
	}
	return h, h.OK
}

// maybeWake 以单飞 + 冷却的方式在后台执行 wake_cmd。
func (r *Router) maybeWake(b client.Backend) {
	r.mu.Lock()
	if t, ok := r.waking[b.Name]; ok && time.Since(t) < wakeCooldown {
		r.mu.Unlock()
		return
	}
	r.waking[b.Name] = time.Now()
	r.mu.Unlock()

	Logf("WAKE-ASYNC backend=%s", b.Name)
	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	cmd := exec.CommandContext(ctx, "sh", "-c", b.WakeCmd)
	// 必须同步 Start：调用方（一次性 exec）可能几十毫秒后就退出，
	// 纯 goroutine 里的 Start 会来不及执行，唤醒就丢了。
	if err := cmd.Start(); err != nil {
		cancel()
		Logf("WAKE-ASYNC-START-ERR backend=%s err=%v", b.Name, err)
		return
	}
	go func() {
		defer cancel()
		err := cmd.Wait()
		if err != nil {
			Logf("WAKE-ASYNC-ERR backend=%s err=%v", b.Name, err)
		} else {
			Logf("WAKE-ASYNC-OK backend=%s", b.Name)
		}
		r.Invalidate(b.Name)
	}()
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

// Pick 选出第一个可用后端。
//
// needSession=true 时只考虑声明支持会话的后端；
// 容量判断用执行端自报的 active/max_jobs，避免把请求压给已饱和的实例。
func (r *Router) Pick(ctx context.Context, needSession bool) (client.Backend, client.Health, error) {
	var lastErr error
	for _, b := range r.ordered() {
		if needSession && !b.Session {
			continue
		}
		if !needSession && !b.Exec {
			continue
		}
		h, ok := r.healthy(ctx, b)
		// 缓存里的 active 会过期：显示饱和时重探一次，避免误判把请求推给空闲实例。
		if !ok || saturated(h, needSession) {
			r.Invalidate(b.Name)
			h, ok = r.healthy(ctx, b)
		}
		if !ok {
			lastErr = fmt.Errorf("%s: unhealthy (%s)", b.Name, h.ErrText)
			continue
		}
		if saturated(h, needSession) {
			active, limit := capacity(h, needSession)
			lastErr = fmt.Errorf("%s: saturated (%d/%d)", b.Name, active, limit)
			continue
		}
		return b, h, nil
	}
	if r.cfg.FallbackLocal {
		for _, b := range r.ordered() {
			if b.Local {
				return b, client.Health{OK: true, Name: b.Name}, nil
			}
		}
	}
	if lastErr == nil {
		lastErr = client.ErrNoBackend
	}
	return client.Backend{}, client.Health{}, lastErr
}

// Candidates 返回按优先级排序的可用后端列表，供 shim 逐个尝试。
func (r *Router) Candidates(ctx context.Context, needSession bool) []client.Backend {
	var out []client.Backend
	for _, b := range r.ordered() {
		if needSession && !b.Session {
			continue
		}
		if !needSession && !b.Exec {
			continue
		}
		h, ok := r.healthy(ctx, b)
		if !ok || saturated(h, needSession) {
			r.Invalidate(b.Name)
			h, ok = r.healthy(ctx, b)
		}
		if !ok {
			continue
		}
		if saturated(h, needSession) {
			continue
		}
		out = append(out, b)
	}
	return out
}

// All 返回全部后端（含不可用），用于状态展示。
func (r *Router) All(ctx context.Context) []struct {
	Backend client.Backend
	Health  client.Health
	OK      bool
} {
	out := make([]struct {
		Backend client.Backend
		Health  client.Health
		OK      bool
	}, 0, len(r.cfg.Backends))
	for _, b := range r.ordered() {
		h, ok := r.healthy(ctx, b)
		out = append(out, struct {
			Backend client.Backend
			Health  client.Health
			OK      bool
		}{b, h, ok})
	}
	return out
}

// Invalidate 清掉某个后端的健康缓存，用于失败后立刻重探。
func (r *Router) Invalidate(name string) {
	r.mu.Lock()
	delete(r.cache, name)
	r.mu.Unlock()
}
