// Package dash 提供一个只读的 bridge 面板：把各后端容量 + 主机画像 + 趋势
// 聚合成一个页面，数据全部来自 /v1/health 与 /v1/sysinfo。
//
// 为什么放在控制面而不是执行端：面板要回答的是"这些后端里谁还能接活"，
// 只有控制面同时看得见全部后端；执行端跑 serve 时只能看见自己。
//
// 采集是后台定时做的，页面每个请求只读内存里的快照——浏览器刷新再频繁
// 也不会把 N 个后端的健康检查打成风暴。
package dash

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/proto"
	"github.com/stickland1101/bridge/internal/router"
)

// Sample 是一个时间点的趋势样本（只存画曲线要用的几个数，省内存）。
type Sample struct {
	TS       int64   `json:"ts"`
	MemUsed  float64 `json:"mem"`  // 内存占用 %
	SwapUsed int64   `json:"swap"` // Swap 已用 MB
	Load1    float64 `json:"load"` // 1 分钟负载
	Procs    int     `json:"procs"`
}

// Backend 是面板上的一张卡片。
type Backend struct {
	Name         string        `json:"name"`
	URL          string        `json:"url"`
	Local        bool          `json:"local"`
	OK           bool          `json:"ok"`
	LatencyMS    int64         `json:"latency_ms"`
	Active       int64         `json:"active"`
	MaxJobs      int           `json:"max_jobs"`
	Sessions     int64         `json:"sessions"`
	MaxSessions  int           `json:"max_sessions"`
	SessionIdleS int           `json:"session_idle_s"`
	Note         string        `json:"note"`
	Err          string        `json:"err"`
	Sys          proto.SysInfo `json:"sys"`
	History      []Sample      `json:"history"`
}

// Snapshot 是一次完整采集的结果。
type Snapshot struct {
	TS       int64     `json:"ts"`
	Backends []Backend `json:"backends"`
}

// Collector 定时采集并保留环形历史。
type Collector struct {
	rt      *router.Router
	history int                  // 每个后端保留的样本数
	local   func() proto.SysInfo // local 后端画像采集（由 cmd 注入，避免依赖 server 包）

	mu   sync.RWMutex
	snap Snapshot
	hist map[string][]Sample
}

// New 构造采集器。history <= 0 时用 90。
func New(rt *router.Router, history int, local func() proto.SysInfo) *Collector {
	if history <= 0 {
		history = 90
	}
	return &Collector{rt: rt, history: history, local: local, hist: map[string][]Sample{},
		snap: Snapshot{TS: time.Now().Unix()}}
}

// Snapshot 返回最近一次采集结果的深拷贝（调用方可以随便改）。
func (c *Collector) Snapshot() Snapshot {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := Snapshot{TS: c.snap.TS, Backends: make([]Backend, len(c.snap.Backends))}
	copy(out.Backends, c.snap.Backends)
	for i := range out.Backends {
		out.Backends[i].History = append([]Sample{}, c.snap.Backends[i].History...)
	}
	return out
}

// Run 后台定时采集，直到 ctx 结束。首轮立即执行，页面不会先空一拍。
func (c *Collector) Run(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = 5 * time.Second
	}
	t := time.NewTicker(interval)
	defer t.Stop()
	c.Refresh(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			c.Refresh(ctx)
		}
	}
}

// Refresh 采集一轮：容量来自 router 的健康缓存，画像现拉。
func (c *Collector) Refresh(ctx context.Context) Snapshot {
	rows := c.rt.All(ctx)
	byName := make(map[string]router.Row, len(rows))
	for _, r := range rows {
		byName[r.Backend.Name] = r
	}

	// 按优先级排序展示，与 CLI status 的顺序一致。
	backends := c.rt.Config().Backends
	ordered := append([]client.Backend(nil), backends...)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].Priority > ordered[j].Priority })

	out := Snapshot{TS: time.Now().Unix(), Backends: make([]Backend, 0, len(ordered))}
	for _, b := range ordered {
		row := byName[b.Name]
		e := Backend{
			Name:         b.Name,
			URL:          b.URL,
			Local:        b.Local,
			OK:           row.OK,
			LatencyMS:    row.Health.LatencyM,
			Active:       row.Health.Active,
			MaxJobs:      row.Health.MaxJobs,
			Sessions:     row.Health.Sessions,
			MaxSessions:  row.Health.MaxSessions,
			SessionIdleS: row.Health.SessionIdleS,
			Note:         row.Health.ErrText,
			Sys:          b2s(b.Local, row, c.local, ctx),
		}
		if e.Local {
			e.Note = "本机执行"
		}
		// 两类错误分开展示：note 是"后端连不上"，err 是"后端活着但吐不出画像"
		// （典型是旧版本执行端）。混在一起会让人以为服务挂了。
		e.Err = e.Sys.ErrText
		out.Backends = append(out.Backends, e)
	}

	out.TS = time.Now().Unix()
	c.mu.Lock()
	for i := range out.Backends {
		e := &out.Backends[i]
		if e.Sys.OK {
			s := Sample{TS: out.TS, MemUsed: e.Sys.MemUsedP, SwapUsed: e.Sys.SwapUsedM,
				Load1: e.Sys.Load1, Procs: e.Sys.Procs}
			h := append(c.hist[e.Name], s)
			if len(h) > c.history {
				h = h[len(h)-c.history:]
			}
			c.hist[e.Name] = h
		}
		// 用空切片而非 nil：JSON 里给前端 [] 比 null 好处理。
		e.History = append([]Sample{}, c.hist[e.Name]...)
	}
	c.snap = out
	c.mu.Unlock()

	// 不能在持写锁时调 Snapshot：RWMutex 不可重入，会自己把自己锁死。
	return c.Snapshot()
}

// b2s 取单个后端的画像：local 走注入的采集函数，远端走 HTTP。
func b2s(local bool, row router.Row, fn func() proto.SysInfo, ctx context.Context) proto.SysInfo {
	if local {
		if fn == nil {
			return proto.SysInfo{Name: row.Backend.Name, ErrText: "本地采集未启用"}
		}
		return fn()
	}
	// 后端连健康检查都过不了时不要再打一次 sysinfo，省一个超时等待。
	if !row.OK {
		return proto.SysInfo{Name: row.Backend.Name, ErrText: orDefault(row.Health.ErrText, "unreachable")}
	}
	si := client.New(row.Backend).SysInfo(ctx)
	si.Name = row.Backend.Name
	return si
}

func orDefault(s, def string) string {
	if strings.TrimSpace(s) == "" {
		return def
	}
	return s
}

// Options 是面板服务的参数。
type Options struct {
	Listen   string        // 监听地址
	Interval time.Duration // 采集间隔
	Auth     string        // "user:pass"，空表示不做认证（仅允许回环监听）
}

// CheckOptions 校验参数并在不安全组合时拒绝启动。
//
// 安全默认：面板暴露内存/进程等主机信息，绑到非回环地址却不设认证
// 等于把这些数据公开到公网，因此宁可拒绝启动也不"默认无密"。
func CheckOptions(o Options) error {
	if o.Listen == "" {
		return fmt.Errorf("缺少监听地址")
	}
	host, _, err := net.SplitHostPort(o.Listen)
	if err != nil {
		return fmt.Errorf("监听地址 %q 非法: %w", o.Listen, err)
	}
	if o.Auth == "" {
		ip := net.ParseIP(host)
		if host != "localhost" && (ip == nil || !ip.IsLoopback()) {
			return fmt.Errorf("监听 %s 不是回环地址，必须用 -auth user:pass 加认证", o.Listen)
		}
		return nil
	}
	if !strings.Contains(o.Auth, ":") {
		return fmt.Errorf("-auth 必须是 user:pass 形式")
	}
	return nil
}

// Handler 返回面板的 HTTP 处理链：页面 + /api/state。
//
// 路径按"后缀"匹配，是为了能挂在任意前缀后面（nginx 的 /dash/ 之类）：
// 反代时前缀会被剥掉或保留，后缀匹配两种都能用，前端则用相对路径取数。
func (c *Collector) Handler(authSpec string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		raw := r.URL.Path
		p := strings.TrimSuffix(raw, "/")
		switch {
		case strings.HasSuffix(p, "/api/state"):
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			_ = json.NewEncoder(w).Encode(c.Snapshot())
		case raw == "/" || strings.HasSuffix(raw, "/") || strings.HasSuffix(p, "/index.html"):
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			_, _ = w.Write([]byte(Page))
		default:
			http.NotFound(w, r)
		}
	})
	if authSpec == "" {
		return mux
	}
	user, pass, _ := strings.Cut(authSpec, ":")
	return basicAuth(mux, user, pass)
}

// basicAuth 用常数时间比较，避免按响应时间猜密码。
func basicAuth(next http.Handler, user, pass string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if !ok || subtle.ConstantTimeCompare([]byte(u), []byte(user)) != 1 ||
			subtle.ConstantTimeCompare([]byte(p), []byte(pass)) != 1 {
			w.Header().Set("WWW-Authenticate", `Basic realm="bridge dash"`)
			http.Error(w, "401 unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}
