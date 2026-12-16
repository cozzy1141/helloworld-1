package main

// 单进程多 relay group。
//
// 每个 group 对应一条注册入口（listen.relay 端口）+ 一套验签密钥 + 一组后端。
// 它们共享同一个进程，但不共享 token、allowed 表、后端端口或执行端注册表：
// 一个 group 停用/重启不会把另一个 group 的执行端踢掉（除非进程整体退出）。
//
// 控制面通过 relay-control.json 启停 group；relay 把实际状态写到
// relay-status.json 供 dash 展示。文件格式见 internal/relayctl。

import (
	"context"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/execstate"
	"github.com/stickland1101/bridge/internal/executor"
	"github.com/stickland1101/bridge/internal/relay"
	"github.com/stickland1101/bridge/internal/relayctl"
	"github.com/stickland1101/bridge/internal/stateowner"
	"github.com/stickland1101/bridge/internal/tunnel"
)

// pureJSONLifecycleLogf 返回生命周期行的纯 JSON 写出通道：flags=0 的
// logger 只写行本身（+ 必要换行），不加标准 log 的时间戳前缀、不加
// relay[<id>] 前缀。理由：生命周期行自带 ts（Unix 秒 int64），标准 log
// 前缀纯属重复且破坏「行首即 {」的纯 JSON 契约——dash logparse 只对行首
// { 走结构化路径，带前缀行会 fallthrough 到 legacy 文本解析而误判
// inferred/colab（复验 3723 Item 5）。旧文本 relay 日志仍走 Logf 通道
// （带时间戳 relay[<id>] 前缀），不受此通道影响。
// 用 Print 而非 Printf：行内 % 等字符按字面输出，不作格式串解释。
func pureJSONLifecycleLogf(out io.Writer) func(string) {
	l := log.New(out, "", 0)
	return func(line string) { l.Print(line) }
}

type relayGroup struct {
	id     string
	port   int
	listen string

	rs  *relay.Server
	ln  net.Listener
	srv *http.Server
	// done 关闭策略轮询 goroutine，不影响 relay.Server 自己管理的隧道。
	done chan struct{}

	mu      sync.Mutex
	enabled bool
	err     string
}

// newRelayGroup 为同一 listen.relay 端口的一组策略建一个独立 relay。
// 老调用方（单 group / 测试）走这里，拿到私有端口表，行为不变。
func newRelayGroup(pols []executor.Policy, dir string, maxConns int,
	refresh time.Duration, control *relayctl.ControlFile, sinks ...relay.DeathSink) (*relayGroup, error) {
	return newRelayGroupTuned(pols, dir, maxConns, refresh, control, tunnel.Options{}, sinks...)
}

// newRelayGroupTuned 与原入口相同，但把隧道调参写进 relay.Config.Tunnel。
// 零值 tunnel.Options 走 tunnel 自己的默认值，行为与改前一致。
func newRelayGroupTuned(pols []executor.Policy, dir string, maxConns int,
	refresh time.Duration, control *relayctl.ControlFile, topt tunnel.Options, sinks ...relay.DeathSink) (*relayGroup, error) {
	return newRelayGroupWithLocksTuned(pols, dir, maxConns, refresh, control, topt, relay.NewAddrLocks(), sinks...)
}

// newRelayGroupWithLocks 与 newRelayGroup 相同，但多个 group 共享一份端口表。
// `executor relay -all` 用它保证 canonical/backends.json 重复声明同一
// listen.backend 时只绑一次，后声明的 group 跳过而不是二次 bind。
func newRelayGroupWithLocks(pols []executor.Policy, dir string, maxConns int,
	refresh time.Duration, control *relayctl.ControlFile, locks *relay.AddrLocks, sinks ...relay.DeathSink) (*relayGroup, error) {
	return newRelayGroupWithLocksTuned(pols, dir, maxConns, refresh, control, tunnel.Options{}, locks, sinks...)
}

// newRelayGroupWithLocksTuned 是带隧道调参的共享端口表版本。
func newRelayGroupWithLocksTuned(pols []executor.Policy, dir string, maxConns int,
	refresh time.Duration, control *relayctl.ControlFile, topt tunnel.Options,
	locks *relay.AddrLocks, sinks ...relay.DeathSink) (*relayGroup, error) {
	if len(pols) == 0 {
		return nil, fmt.Errorf("空 relay group")
	}
	port := pols[0].Listen.Relay
	id := strconv.Itoa(port)
	// 2026-12-14 起 relay.Server 支持按注册名取 token（TokenSourceFor）：
	// 同一 group 内不再强制共用 token_file（设备 enrollment 每台一把钥匙）。
	// 全组仍相同的时候保留旧路径，行为与日志逐字不变。
	tokenFile := pols[0].TokenFile
	sharedToken := true
	for _, p := range pols {
		if p.TokenFile != tokenFile {
			sharedToken = false
		}
	}
	names := make([]string, 0, len(pols))
	for _, p := range pols {
		if p.Listen.Relay != port {
			return nil, fmt.Errorf("group %d 内监听端口不一致：%d", port, p.Listen.Relay)
		}
		names = append(names, p.Name)
	}
	// sinks 可选：老测试只传 5 个参数（不落盘），生产路径传共享 reporter。
	var death relay.DeathSink
	if len(sinks) > 0 {
		death = sinks[0]
	}
	// leased-runtime 组（colab/kaggle/modelscope）：注册额外绑定活跃租约
	// （LeaseFile 来自策略同名字段）；常驻执行端只验 token，注册成功打告警。
	// 组 B 可能同时挂 kaggle 与 modelscope，两者租约文件不同，逐个都带上。
	groupKind := "agent"
	if pols[0].IsLeasedRuntime() {
		groupKind = pols[0].Kind
	}
	leaseFiles := make([]string, 0, len(pols))
	seenLease := map[string]bool{}
	// 注册名 -> 该执行端策略绑定的租约文件。Kaggle 已改为每租约唯一注册名
	// （与 lease 文件 Backend 同名，如 kaggle-balsercamps{,-2,...}），校验按
	// 注册名选文件并做 Backend==name && ID==lease 逐租约绑定。遗留共享名
	// （kaggle/kaggle-probe）仍走 relay 侧 4:1 兼容，待旧 kernel 退役。
	leaseFilesByName := make(map[string][]string)
	seenByName := make(map[string]map[string]bool)
	for _, p := range pols {
		if p.LeaseFile == "" {
			continue
		}
		if !seenLease[p.LeaseFile] {
			seenLease[p.LeaseFile] = true
			leaseFiles = append(leaseFiles, p.LeaseFile)
		}
		if seenByName[p.Name] == nil {
			seenByName[p.Name] = map[string]bool{}
		}
		if !seenByName[p.Name][p.LeaseFile] {
			seenByName[p.Name][p.LeaseFile] = true
			leaseFilesByName[p.Name] = append(leaseFilesByName[p.Name], p.LeaseFile)
		}
	}
	var tokenSource func() string
	var tokenSourceFor func(string) string
	backendTokenFile := tokenFile
	if sharedToken {
		tokenSource = relay.TokenSourceFromFile(tokenFile)
	} else {
		if dir == "" {
			return nil, fmt.Errorf("group %d 内 token_file 不一致且没有策略目录：无法按名取密钥", port)
		}
		// 每个名字查自己的策略 token 文件；relay 热加载新增/轮换都跟得住。
		tokenSourceFor = policyTokenSource(dir, port)
		backendTokenFile = ""
	}
	cfg := relay.Config{
		TokenSource:    tokenSource,
		TokenSourceFor: tokenSourceFor,
		Backends:       names,
		BackendsSource: func() []relay.BackendSpec {
			return policyBackendsFor(dir, port, backendTokenFile)
		},
		MaxConns:         maxConns,
		Tunnel:           topt,
		GroupKind:        groupKind,
		LeaseFile:        pols[0].LeaseFile,
		LeaseFiles:       leaseFiles,
		LeaseFilesByName: leaseFilesByName,
		RequireLease:     pols[0].IsLeasedRuntime(),
		LeaseGrace:       os.Getenv("BRIDGE_RELAY_LEASE_GRACE") == "1",
		// provider 推导的 register-<provider> 别名（legacy 组为空，只有默认路径）。
		RegisterPaths: executor.RegisterPathsFor(pols),
		// 生命周期日志 schema：组内 provider 一致时填（一组多厂商留空），
		// 日志行走无时间戳前缀、无 "relay[<id>]" 前缀的纯 JSON 通道
		// （pureJSONLifecycleLogf，flags=0），行首即 { 可结构化解析。
		Provider:      groupProvider(pols),
		LifecycleLogf: pureJSONLifecycleLogf(os.Stderr),
		DeathSink:     death,
		AddrLocks:     locks,
		AddrOwner:     id,
		AddrLabel:     id,
		Logf: func(format string, args ...any) {
			all := make([]any, 0, len(args)+1)
			all = append(all, id)
			all = append(all, args...)
			log.Printf("relay[%s] "+format, all...)
		},
	}
	rs := relay.New(cfg)
	ln, err := net.Listen("tcp", pols[0].RelayListen())
	if err != nil {
		return nil, fmt.Errorf("group %s listen %s: %w", id, pols[0].RelayListen(), err)
	}
	// 注册端口已被本 group 持有。策略里若有人把 listen.backend 也写成这
	// 个端口（19002 双绑事故），SyncBackends 会静默跳过而不是反复报错。
	rs.ReserveAddr(pols[0].RelayListen())
	rs.ReserveAddr(ln.Addr().String())
	g := &relayGroup{
		id:     id,
		port:   port,
		listen: pols[0].RelayListen(),
		rs:     rs,
		ln:     ln,
		srv:    &http.Server{Handler: rs.Handler(), ReadHeaderTimeout: 10 * time.Second},
		done:   make(chan struct{}),
	}

	// 初始状态来自控制文件；缺失/未知 group 默认启用。
	// 先设置状态再对外 Serve，避免启动瞬间放进来一个本该被拒绝的注册。
	g.enabled = control.Enabled(id)
	rs.SetEnabled(g.enabled)
	if g.enabled {
		if added, removed := rs.SyncBackends(); len(added) > 0 || len(removed) > 0 {
			log.Printf("relay[%s] 初始同步: +%v -%v", id, added, removed)
		}
	}
	go func() {
		if err := g.srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			g.setErr(err.Error())
			log.Printf("relay[%s] register serve: %v", id, err)
		}
	}()
	if refresh > 0 {
		go g.refreshLoop(refresh)
	}
	log.Printf("relay[%s] group 就绪 listen=%s backends=%v enabled=%v",
		id, g.listen, names, g.enabled)
	return g, nil
}

// groupProvider 组内 provider 唯一时返回它，否则空（多厂商同组不冒充）。
func groupProvider(pols []executor.Policy) string {
	seen := map[string]bool{}
	one := ""
	for _, p := range pols {
		if p.Provider == "" {
			continue
		}
		seen[p.Provider] = true
		one = p.Provider
	}
	if len(seen) == 1 {
		return one
	}
	return ""
}

func (g *relayGroup) refreshLoop(d time.Duration) {
	t := time.NewTicker(d)
	defer t.Stop()
	for {
		select {
		case <-g.done:
			return
		case <-t.C:
			if added, removed := g.rs.SyncBackends(); len(added) > 0 || len(removed) > 0 {
				log.Printf("relay[%s] 策略热加载: +%v -%v", g.id, added, removed)
			}
		}
	}
}

// setEnabled 应用期望状态。返回是否发生变化。
func (g *relayGroup) setEnabled(on bool) bool {
	g.mu.Lock()
	if g.enabled == on {
		g.mu.Unlock()
		return false
	}
	g.enabled = on
	g.mu.Unlock()

	g.rs.SetEnabled(on)
	if on {
		if added, removed := g.rs.SyncBackends(); len(added) > 0 || len(removed) > 0 {
			log.Printf("relay[%s] 启用后重开后端: +%v -%v", g.id, added, removed)
		}
		log.Printf("relay[%s] 已启用（接受新注册）", g.id)
	} else {
		log.Printf("relay[%s] 已停用（拒绝新注册、断开已挂载执行端）", g.id)
	}
	return true
}

func (g *relayGroup) setErr(s string) {
	g.mu.Lock()
	g.err = s
	g.mu.Unlock()
}

func (g *relayGroup) status() relayctl.GroupStatus {
	g.mu.Lock()
	enabled, errText := g.enabled, g.err
	g.mu.Unlock()
	agents := g.rs.Agents()
	names := g.rs.BackendNames()
	st := relayctl.GroupStatus{
		ID:       g.id,
		Listen:   g.listen,
		Enabled:  enabled,
		Agents:   len(agents),
		Members:  names,
		Backends: names,
		Error:    errText,
		Updated:  time.Now().Unix(),
	}
	// 后端端口级状态：绑端口失败与 REGISTER 被拒原因也落盘，
	// 面板才能分清“端口被占用”与“没有执行端挂载”。
	for _, bs := range g.rs.BackendStatuses() {
		st.BackendStates = append(st.BackendStates, relayctl.BackendStatus{
			Name:     bs.Name,
			Addr:     bs.Addr,
			Listen:   bs.Listen,
			Error:    bs.Error,
			FailedAt: bs.FailedAt,
			Reject:   bs.Reject,
			RejectAt: bs.RejectAt,
		})
	}
	if r, ok := g.rs.LastReject(); ok {
		st.RejectName = r.Name
		st.Reject = r.Reason
		st.RejectAt = r.At.Unix()
	}
	// 回测可观测面：真实计数与热加载变更。日志可能被限频，状态文件不丢。
	sd := g.rs.StreamDropStats()
	st.StreamDrops = &relayctl.StreamDropStats{
		Total:         sd.Total,
		ByClass:       copyUint64Map(sd.ByClass),
		LogSuppressed: sd.LogSuppressed,
		LastAt:        sd.LastAt,
	}
	hr := g.rs.HotReloadStats()
	st.HotReload = &relayctl.HotReloadStatus{
		Syncs:             hr.Syncs,
		Added:             hr.Added,
		Removed:           hr.Removed,
		SourceUnavailable: hr.SourceUnavailable,
		LastSyncAt:        hr.LastSyncAt,
		LastChangeAt:      hr.LastChangeAt,
		LastAdded:         append([]string(nil), hr.LastAdded...),
		LastRemoved:       append([]string(nil), hr.LastRemoved...),
	}
	return st
}

func copyUint64Map(in map[string]uint64) map[string]uint64 {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]uint64, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func (g *relayGroup) close() {
	select {
	case <-g.done:
	default:
		close(g.done)
	}
	g.rs.SetEnabled(false)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = g.srv.Shutdown(ctx)
	_ = g.ln.Close()
}

// relayGroupOptions 是 runRelayGroups 的参数。
type relayGroupOptions struct {
	PolicyDir   string
	ControlPath string
	StatusPath  string
	// BridgeDBPath 非空时把状态镜像到统一 DB；失败只记日志，JSON 仍权威。
	BridgeDBPath   string
	BridgeDBSocket string // When set, never fall back to a direct DB writer.
	MaxConns       int
	PolicyRefresh  time.Duration
	// EventsPath/DeadPath 是 ROOTFIX-L2 死亡信号的落盘路径（空取默认）。
	EventsPath string
	DeadPath   string
	// AddrLocks 让本次启动的全部 group 共享进程级端口占用表；空则新建。
	AddrLocks *relay.AddrLocks
	// Tunnel 是 relay 侧隧道调参（窗口/心跳/早期授信/pong 超时）。
	Tunnel tunnel.Options
}

// deathReporter 构造全进程共享的死亡信号写入端（多个 group 共用一个，
// 事件流按名字排序追加，跨 group 无冲突）。
func (o relayGroupOptions) deathReporter() *execstate.Reporter {
	r := execstate.NewReporter(execstate.Options{
		EventsPath: o.EventsPath,
		DeadPath:   o.DeadPath,
		Logf:       log.Printf,
	})
	log.Printf("执行端死亡信号：events=%s mirror=%s dead=%s",
		r.EventsPath, r.MirrorPath, r.DeadPath)
	return r
}

// runRelayGroups 启动全部 group 并阻塞到 SIGINT/SIGTERM。
//
// SIGHUP 只做一次“重读控制文件 + 重扫策略”，不重启进程；
// 这样运维改策略/启停 group 不会掐断其它 group 的在线会话。
func runRelayGroups(pols []executor.Policy, opt relayGroupOptions) {
	ports := executor.RelayPorts(pols)
	if len(ports) == 0 {
		log.Fatalf("%s 下没有带 listen.relay 的策略", opt.PolicyDir)
	}

	control, err := relayctl.LoadControl(opt.ControlPath)
	if err != nil {
		// 启动时控制文件损坏：按“全部启用”启动，避免因为一个坏文件让
		// 整个控制面没有 relay。运行期损坏则保持当前状态，见下。
		log.Printf("relay 控制文件读取失败，按全部启动作业：%v", err)
		control = relayctl.NewControl()
	}

	var unified *bridgedb.Store
	var owner *stateowner.Client
	if opt.BridgeDBSocket != "" {
		owner = stateowner.NewClient(opt.BridgeDBSocket)
	} else if opt.BridgeDBPath != "" {
		u, uerr := bridgedb.Open(context.Background(), bridgedb.Options{
			Path: opt.BridgeDBPath, Role: "relay", Version: Version,
		})
		if uerr != nil {
			log.Printf("relay 统一 DB 镜像已禁用（JSON 保持权威）：%v", uerr)
		} else if h := u.Health(context.Background()); h.Status != "ok" {
			log.Printf("relay 统一 DB 镜像已禁用（degraded=%s，JSON 保持权威）", h.DegradedReason)
			_ = u.Close()
		} else {
			unified = u
			defer unified.Close()
			log.Printf("relay 统一 DB 镜像启用：%s（JSON 仍是权威）", opt.BridgeDBPath)
		}
	}

	sink := opt.deathReporter()
	locks := opt.AddrLocks
	if locks == nil {
		locks = relay.NewAddrLocks()
	}
	groups := make([]*relayGroup, 0, len(ports))
	for _, port := range ports {
		g, err := newRelayGroupWithLocksTuned(executor.RelayGroup(pols, port), opt.PolicyDir,
			opt.MaxConns, opt.PolicyRefresh, control, opt.Tunnel, locks, sink)
		if err != nil {
			// 注册端口起不来就整体失败：半套 relay 比没有更难查。
			for _, started := range groups {
				started.close()
			}
			log.Fatalf("启动 relay group 失败: %v", err)
		}
		groups = append(groups, g)
	}

	writeStatus := func() {
		now := time.Now()
		st := &relayctl.StatusFile{PID: os.Getpid(), Updated: now.Unix()}
		for _, g := range groups {
			st.Groups = append(st.Groups, g.status())
		}
		if err := relayctl.WriteStatus(opt.StatusPath, st); err != nil {
			log.Printf("relay 状态文件写入失败：%v", err)
			return // The mirror must not lead the authoritative legacy file.
		}
		if owner != nil && opt.StatusPath != "" {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_, err := owner.PublishRelay(ctx, relayctl.OwnerSnapshot(st, now.UnixMilli()))
			cancel()
			if err != nil {
				log.Printf("relay 单写者状态镜像失败（JSON 保持权威）：%v", err)
			}
		} else if unified != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			err := relayctl.WriteUnifiedStatus(ctx, unified, st)
			cancel()
			if err != nil {
				log.Printf("relay 统一 DB 镜像写入失败（JSON 保持权威）：%v", err)
			}
		}
	}
	writeStatus()

	sig := make(chan os.Signal, 2)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	lastStatus := time.Now()

	reload := func() {
		ctl, err := relayctl.LoadControl(opt.ControlPath)
		if err != nil {
			// 运行期读不到/读坏了：保持当前状态，绝不因为一次瞬时错误
			// 把正在服务的 group 停掉。
			log.Printf("relay 控制文件读取失败（保持当前状态）：%v", err)
			return
		}
		changed := false
		for _, g := range groups {
			if g.setEnabled(ctl.Enabled(g.id)) {
				changed = true
			}
		}
		if changed {
			writeStatus()
			lastStatus = time.Now()
		}
	}

	for {
		select {
		case s := <-sig:
			if s == syscall.SIGHUP {
				reload()
				for _, g := range groups {
					if added, removed := g.rs.SyncBackends(); len(added) > 0 || len(removed) > 0 {
						log.Printf("relay[%s] SIGHUP 热加载: +%v -%v", g.id, added, removed)
					}
				}
				continue
			}
			log.Printf("relay 多 group 进程退出（%v）", s)
			for _, g := range groups {
				g.close()
			}
			return
		case <-tick.C:
			reload()
			// 状态里包含 agent 数，按 5s 周期刷新即可，避免每秒写盘。
			if time.Since(lastStatus) >= 5*time.Second {
				writeStatus()
				lastStatus = time.Now()
			}
		}
	}
}

// allPortsListening 报告一组 register 端口是否都已经有人在听。
// 只给 -if-idle 用；不做健康判断，只看端口占用。
func allPortsListening(ports []int) bool {
	if len(ports) == 0 {
		return false
	}
	for _, p := range ports {
		conn, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(p), 300*time.Millisecond)
		if err != nil {
			return false
		}
		_ = conn.Close()
	}
	return true
}
