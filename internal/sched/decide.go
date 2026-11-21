package sched

import (
	"os"
	"sort"
	"time"
)

// 决策结果。
const (
	DecisionLocal   = "local"
	DecisionRemote  = "remote"
	DecisionQueue   = "queue"
	DecisionFail    = "fail"
	DecisionObserve = "observe"
)

// Candidate 是一个执行端候选（由 shim 从 router 的 health 构造）。
type Candidate struct {
	Name           string
	Healthy        bool
	Saturated      bool
	Priority       int
	CanSession     bool
	CanAgent       bool // 该后端是否具备运行本 agent 的条件（如 claude 二进制/MCP 模式）
	MemTotalMB     int64
	MemAvailMB     int64
	MemWorkingMB   int64
	MemHighMB      int64
	MemMaxMB       int64
	Load1          float64
	CPU            int
	Sessions       int64
	MaxSessions    int
	PressureFull10 float64
}

// Request 是一次放置请求。
type Request struct {
	Key   string // sid:<id> 或 cwd:<path>
	Agent string
	Cwd   string
	Pin   string // "" | "local" | 后端名（来自 placement.json）
	// RemoteCapable 表示当前 agent 是否具备远端运行能力（例如 claude 需要
	// 远端二进制/模式；pi 为 true）。
	RemoteCapable bool
	Candidates    []Candidate
	// EstLocalMB/EstRemoteMB 覆盖策略里的估计值（0 表示用策略默认）。
	EstLocalMB  int64
	EstRemoteMB int64
	// Resume 表示这是对已有会话的恢复（--resume），不是新会话。
	Resume bool
	// Now 用于测试注入；零值取 time.Now()。
	Now time.Time
}

// Decision 是放置结论。Mode=observe 时 Predicted* 是“如果用 enforce 会怎么选”。
type Decision struct {
	Mode             string
	Backend          string
	Reason           string
	PredictedMode    string
	PredictedBackend string
	// Ordered 是远端候选的优先顺序（第一个是首选）。
	Ordered []string
	Lease   Lease
	// 观测数据，写进 shim 日志/面板。
	LocalHeadroomMB int64
	LocalCLICount   int
	LocalAdapters   int
	LocalWorkingMB  int64
}

// Manager 把策略、本机画像与租约文件组合起来做决策。
type Manager struct {
	Policy Policy
	Store  *Store
	// Usage 可注入本机画像（测试用）；nil 时用 SnapshotLocal。
	Usage func() LocalUsage
}

// NewManager 构造调度器。
func NewManager(p Policy, store *Store) *Manager {
	if store == nil {
		store = OpenStore("")
	}
	return &Manager{Policy: p, Store: store}
}

func (m *Manager) usage() LocalUsage {
	if m.Usage != nil {
		return m.Usage()
	}
	return SnapshotLocal(m.Policy.Local.CgroupPath)
}

// Decide 返回一次放置决策。enforce 模式下会写租约；observe/off 只读。
func (m *Manager) Decide(req Request) (Decision, error) {
	if req.Now.IsZero() {
		req.Now = time.Now()
	}
	if m.Policy.Mode == ModeOff {
		return Decision{Mode: DecisionObserve, Reason: "sched off"}, nil
	}
	usage := m.usage()
	mode := m.Policy.Mode

	var d Decision
	if mode == ModeEnforce {
		err := m.Store.Update(func(lf *leasesFile) error {
			d = m.decideLocked(lf, req, usage)
			if d.Mode == DecisionQueue || d.Mode == DecisionFail || d.Mode == DecisionObserve {
				return errNoWrite
			}
			if d.Lease.Key != "" && (d.Mode == DecisionLocal || d.Mode == DecisionRemote) {
				lf.Leases[d.Lease.Key] = d.Lease
			}
			return nil
		})
		return d, err
	}

	// observe：用快照里的租约算“会怎么选”，但不写。
	list, _, err := m.Store.Snapshot()
	if err != nil {
		// 读不到租约不应阻塞会话；按空表预测。
		list = nil
	}
	lf := &leasesFile{Version: 1, Leases: map[string]Lease{}}
	for _, l := range list {
		lf.Leases[l.Key] = l
	}
	pred := m.decideLocked(lf, req, usage)
	d = pred
	d.PredictedMode = pred.Mode
	d.PredictedBackend = pred.Backend
	d.Mode = DecisionObserve
	d.Reason = "observe: " + pred.Reason
	if d.Backend == "" {
		d.Backend = pred.Backend
	}
	return d, nil
}

// decideLocked 是唯一的决策实现；调用方保证 lf 已在锁内（或只读快照）。
func (m *Manager) decideLocked(lf *leasesFile, req Request, usage LocalUsage) Decision {
	pol := m.Policy
	now := req.Now
	reap(lf, now)

	cls := Class(req.Agent)
	ap := pol.agentPolicy(req.Agent)
	localCost := req.EstLocalMB
	if localCost <= 0 {
		localCost = pol.localCost(req.Agent)
	}
	adapterCost := pol.adapterCost(req.Agent)
	remoteCost := req.EstRemoteMB
	if remoteCost <= 0 {
		remoteCost = pol.remoteCost(req.Agent)
	}

	localLeases, adapterLeases := countLiveLeases(lf)
	cliCount := usage.CLICount
	if localLeases > cliCount {
		cliCount = localLeases
	}
	adapterCount := usage.AdapterCount
	if adapterLeases > adapterCount {
		adapterCount = adapterLeases
	}
	headroom := usage.HeadroomMB(pol.Local.MemReserveMB)

	d := Decision{
		LocalHeadroomMB: headroom,
		LocalCLICount:   cliCount,
		LocalAdapters:   adapterCount,
		LocalWorkingMB:  usage.Cgroup.WorkingMB,
	}

	pressureHigh := pol.Local.PressureFullLimit > 0 &&
		usage.Cgroup.PressureFull10 > pol.Local.PressureFullLimit
	// 远端会话只在本地加一个 adapter + shim，不需要按完整 CLI 的 safety 预留；
	// 留 64MB 给 adapter 启动抖动即可，CLI 的大头在执行端。
	const adapterSafetyMB = 64
	adapterFits := !pressureHigh &&
		adapterCount < pol.Local.MaxLocalAdapters &&
		headroom >= adapterCost+adapterSafetyMB
	localFits := adapterFits &&
		cliCount < pol.Local.MaxLocalCLI &&
		headroom >= localCost+pol.Local.SafetyMB
	if req.Resume {
		// 恢复会话不新增 adapter，只追加一个 CLI；按内存而不是名额判断，
		// 否则 codeg 会对被拒的恢复会话反复重试。
		localFits = adapterFits &&
			headroom >= pol.Local.ResumeCostMB+pol.Local.ResumeSafetyMB
	}

	// 1) 活跃租约：同一会话回原处。运行中的进程不能迁移。
	if l, ok := lf.Leases[req.Key]; ok && pidAlive(l.PID, l.StartTicks) {
		if l.Mode == "local" {
			d.Mode = DecisionLocal
			d.Backend = "local"
			d.Reason = "affinity:local"
			return d
		}
		if c, ok := findCandidate(req.Candidates, l.Backend); ok && c.Healthy {
			d.Mode = DecisionRemote
			d.Backend = c.Name
			d.Reason = "affinity:remote"
			d.Lease = l
			return d
		}
		// 远端后端暂时不可用：不悄悄换地方跑，等它重连。
		if !isLocalPin(req.Pin) {
			d.Mode = DecisionQueue
			d.Backend = l.Backend
			d.Reason = "affinity backend unavailable"
			return d
		}
	}

	// 2) 硬放置规则。
	if req.Pin != "" {
		if isLocalPin(req.Pin) {
			if localFits {
				d.Mode = DecisionLocal
				d.Backend = "local"
				d.Reason = "pin:local"
				d.Lease = m.newLease(req, cls, "local", "local", localCost, remoteCost, now)
				return d
			}
			if len(req.Candidates) == 0 && overflowNoExecutor(pol) {
				d.Mode = DecisionLocal
				d.Backend = "local"
				d.Reason = "pin:local no-executor overflow"
				d.Lease = m.newLease(req, cls, "local", "local", localCost, remoteCost, now)
				return d
			}
			d.Mode = DecisionQueue
			d.Reason = "pin:local local full"
			return d
		}
		c, ok := findCandidate(req.Candidates, req.Pin)
		if ok && c.Healthy && c.CanSession && c.CanAgent && remoteFits(c, remoteCost, pol) && adapterFits {
			d.Mode = DecisionRemote
			d.Backend = c.Name
			d.Reason = "pin:" + c.Name
			d.Lease = m.newLease(req, cls, c.Name, "remote", adapterCost, remoteCost, now)
			return d
		}
		d.Mode = DecisionFail
		d.Backend = req.Pin
		d.Reason = "pin backend unavailable or full"
		return d
	}

	// 3) agent 默认落点。
	ordered := rankCandidates(req.Candidates, req.RemoteCapable && adapterFits, remoteCost, pol)
	d.Ordered = names(ordered)

	switch ap.Home {
	case "remote":
		if len(ordered) > 0 {
			c := ordered[0]
			d.Mode = DecisionRemote
			d.Backend = c.Name
			d.Reason = "remote_first"
			d.Lease = m.newLease(req, cls, c.Name, "remote", adapterCost, remoteCost, now)
			return d
		}
		if localFits {
			d.Mode = DecisionLocal
			d.Backend = "local"
			d.Reason = "remote_first local fallback"
			d.Lease = m.newLease(req, cls, "local", "local", localCost, remoteCost, now)
			return d
		}
		if len(req.Candidates) == 0 && overflowNoExecutor(pol) {
			d.Mode = DecisionLocal
			d.Backend = "local"
			d.Reason = "no executor overflow"
			d.Lease = m.newLease(req, cls, "local", "local", localCost, remoteCost, now)
			return d
		}
		d.Mode = DecisionQueue
		d.Reason = "no backend fits"
		return d

	default: // local
		if localFits {
			d.Mode = DecisionLocal
			d.Backend = "local"
			d.Reason = "local_first"
			d.Lease = m.newLease(req, cls, "local", "local", localCost, remoteCost, now)
			return d
		}
		if ap.Spill == "remote" && len(ordered) > 0 {
			c := ordered[0]
			d.Mode = DecisionRemote
			d.Backend = c.Name
			d.Reason = "local full, spill remote"
			d.Lease = m.newLease(req, cls, c.Name, "remote", adapterCost, remoteCost, now)
			return d
		}
		if len(req.Candidates) == 0 && overflowNoExecutor(pol) {
			d.Mode = DecisionLocal
			d.Backend = "local"
			d.Reason = "no executor overflow"
			d.Lease = m.newLease(req, cls, "local", "local", localCost, remoteCost, now)
			return d
		}
		d.Mode = DecisionQueue
		d.Reason = "local full, no spill"
		return d
	}
}

func (m *Manager) newLease(req Request, cls, backend, mode string, estLocal, estRemote int64, now time.Time) Lease {
	return Lease{
		Key:         req.Key,
		Agent:       cls,
		Backend:     backend,
		Mode:        mode,
		PID:         os.Getpid(),
		StartTicks:  SelfStartTicks(),
		AdapterPID:  os.Getppid(),
		CreatedAt:   now.Unix(),
		HeartbeatAt: now.Unix(),
		EstLocalMB:  estLocal,
		EstRemoteMB: estRemote,
	}
}

func overflowNoExecutor(p Policy) bool {
	return p.Local.OverflowNoExecutor == nil || *p.Local.OverflowNoExecutor
}

func isLocalPin(pin string) bool { return pin == "local" }

func countLiveLeases(lf *leasesFile) (local, adapters int) {
	for _, l := range lf.Leases {
		if !pidAlive(l.PID, l.StartTicks) {
			continue
		}
		adapters++
		if l.Mode == "local" {
			local++
		}
	}
	return local, adapters
}

func findCandidate(cs []Candidate, name string) (Candidate, bool) {
	for _, c := range cs {
		if c.Name == name {
			return c, true
		}
	}
	return Candidate{}, false
}

// remoteFits 判断执行端是否能立即接一个会话。
//
// 两本账分开算，不能把 reserve 从“已经扣掉 reserve 的 min(headroom)”里
// 再扣一次：
//   - 宿主 MemAvailable：留 Remote.MemReserveMB 给同机其他 workload；
//   - 执行端 cgroup 的 high/max：留 64MB 作为进程启动抖动。
func remoteFits(c Candidate, estMB int64, pol Policy) bool {
	if !c.Healthy || c.Saturated || !c.CanSession {
		return false
	}
	hostHeadroom, cgHeadroom := candidateHeadrooms(c)
	need := int64(float64(estMB) * pol.Remote.Safety)
	if hostHeadroom > 0 && hostHeadroom-pol.Remote.MemReserveMB < need {
		return false
	}
	if cgHeadroom > 0 && cgHeadroom-64 < need {
		return false
	}
	if c.CPU > 0 && c.Load1 > float64(c.CPU)*pol.Remote.MaxLoadPerCPU {
		return false
	}
	if c.MaxSessions > 0 && c.Sessions >= int64(c.MaxSessions) {
		return false
	}
	if pol.Local.PressureFullLimit > 0 && c.PressureFull10 > pol.Local.PressureFullLimit {
		return false
	}
	return true
}

func candidateHeadrooms(c Candidate) (host, cg int64) {
	host = c.MemAvailMB
	switch {
	case c.MemHighMB > 0:
		cg = c.MemHighMB - c.MemWorkingMB
	case c.MemMaxMB > 0:
		cg = c.MemMaxMB - c.MemWorkingMB
	}
	if cg < 0 {
		cg = 0
	}
	return host, cg
}

// rankCandidates 过滤出可用的执行端并按“余量/负载/优先级”排序。
func rankCandidates(cs []Candidate, remoteAllowed bool, estMB int64, pol Policy) []Candidate {
	if !remoteAllowed {
		return nil
	}
	var out []Candidate
	for _, c := range cs {
		if !c.CanAgent {
			continue
		}
		if !remoteFits(c, estMB, pol) {
			continue
		}
		out = append(out, c)
	}
	sort.SliceStable(out, func(i, j int) bool {
		si := candidateScore(out[i], estMB, pol)
		sj := candidateScore(out[j], estMB, pol)
		return si > sj
	})
	return out
}

func candidateScore(c Candidate, estMB int64, pol Policy) float64 {
	host, cg := candidateHeadrooms(c)
	usable := host
	if host > 0 {
		usable = host - pol.Remote.MemReserveMB
	}
	if cg > 0 {
		v := cg - 64
		if usable <= 0 || v < usable {
			usable = v
		}
	}
	ratio := 0.0
	if estMB > 0 && usable > 0 {
		ratio = float64(usable) / float64(estMB)
	}
	load := 0.0
	if c.CPU > 0 {
		load = c.Load1 / float64(c.CPU)
	}
	return ratio - 10*load + float64(c.Priority)/1000
}

func names(cs []Candidate) []string {
	out := make([]string, 0, len(cs))
	for _, c := range cs {
		out = append(out, c.Name)
	}
	return out
}

// SetBackend 在故障转移到另一个后端后更新租约，避免下一次接续回到死后端。
// 租约不存在时是 no-op（observe 模式本来就不写）。
func (m *Manager) SetBackend(key, backend, mode string) error {
	if m.Policy.Mode != ModeEnforce {
		return nil
	}
	return m.Store.Update(func(lf *leasesFile) error {
		l, ok := lf.Leases[key]
		if !ok {
			return errNoWrite
		}
		l.Backend = backend
		l.Mode = mode
		l.HeartbeatAt = time.Now().Unix()
		lf.Leases[key] = l
		return nil
	})
}

// SetLocal 标记会话已回落本地（或删除远端租约）。
func (m *Manager) SetLocal(key string) error {
	if m.Policy.Mode != ModeEnforce {
		return nil
	}
	return m.Store.Update(func(lf *leasesFile) error {
		l, ok := lf.Leases[key]
		if !ok {
			return errNoWrite
		}
		l.Backend = "local"
		l.Mode = "local"
		l.HeartbeatAt = time.Now().Unix()
		lf.Leases[key] = l
		return nil
	})
}

// Clear 删除一条租约（会话彻底结束/放弃分流）。管理操作，不受 mode 限制。
func (m *Manager) Clear(key string) error {
	return m.Store.Update(func(lf *leasesFile) error {
		if _, ok := lf.Leases[key]; !ok {
			return errNoWrite
		}
		delete(lf.Leases, key)
		return nil
	})
}

// Reap 回收已经不存在的会话租约；返回剩余条数。
func (m *Manager) Reap() (int, error) {
	n := 0
	err := m.Store.Update(func(lf *leasesFile) error {
		reap(lf, time.Now())
		n = len(lf.Leases)
		return nil
	})
	return n, err
}

// QueueWait 返回本地满/无后端时的建议等待时间。
func (m *Manager) QueueWait() time.Duration {
	s := m.Policy.Remote.QueueWaitS
	if s <= 0 {
		return 0
	}
	return time.Duration(s) * time.Second
}

// Status 汇总给 CLI/面板用。
type Status struct {
	Policy     Policy
	Usage      LocalUsage
	Leases     []Lease
	HeadroomMB int64
	Now        int64
}

// Status 返回当前策略、画像与租约快照。
func (m *Manager) Status() Status {
	u := m.usage()
	list, ts, err := m.Store.Snapshot()
	if err != nil {
		list = nil
	}
	return Status{
		Policy:     m.Policy,
		Usage:      u,
		Leases:     list,
		HeadroomMB: u.HeadroomMB(m.Policy.Local.MemReserveMB),
		Now:        ts,
	}
}
