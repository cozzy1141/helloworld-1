package sched

// Codeg ACP adapter 残留回收。
//
// 背景：codeg 的 idle sweep 只断开 ACP 连接，不会 kill adapter/CLI/shim。
// 这些进程父进程是 codeg-server、与 codeg 同 PGID，bridge 原有的 session-idle
// 回收够不到它们，最终把本机内存吃紧，连远端候选也被 adapterFits 全局闸门拒绝。
//
// 判定依据（2026-11-22 在 codeg 0.47.0 上实测）：
//   - 每个活跃连接在 codeg-server 里都有一个线程 acp-conn-<uuid 前 6 位>；
//   - adapter 及其后代的环境变量里都有 CODEG_CLI_CALLER=<完整 connection UUID>。
//
// 安全策略：只有“曾经被观察到活跃、现在线程消失、存活超过阈值”的连接才回收；
// 永远保留最新创建的 KeepNewest 个 adapter；扫描/状态任何异常都 fail-closed。

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	ReapScopeWrapper = "wrapper"
	ReapScopeTree    = "tree"

	DefaultReapCgroup        = "system.slice/codeg.service"
	defaultReapMinAge        = 300 * time.Second
	defaultReapGrace         = 5 * time.Second
	defaultReapMaxKills      = 20
	reapStateVersion         = 1
	reapClockTicks           = 100 // Linux x86_64 常见 USER_HZ
	reapStateTTL             = 24 * time.Hour
	reapStateMaxEntries      = 4096
	reapCallerEnv            = "CODEG_CLI_CALLER"
	reapThreadPrefix         = "acp-conn-"
	reapIdentityHopLimit     = 64
	reapUnlimitedKill    int = int(^uint(0) >> 1)
)

var (
	reapThreadRe = regexp.MustCompile(`(?i)^acp-conn-([0-9a-f]{6})$`)
	reapUUIDRe   = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

// ReapConfig 控制一次回收。零值可用：ProcRoot=/proc、CgroupPath=codeg.service、
// MinAge=300s、StatePath=~/.local/state/bridge/reap-state.json。
type ReapConfig struct {
	CgroupPath string
	ProcRoot   string

	MinAge     time.Duration
	KeepNewest int
	Scope      string

	DryRun           bool
	BootstrapOrphans bool
	Grace            time.Duration
	Sigkill          bool
	MaxKills         int

	StatePath string

	// 测试注入点。
	Now         time.Time
	Signaler    ReapSignaler
	SelfPID     int
	ProtectPIDs []int

	// LeaseAdapterPIDs 是活跃租约里的 adapter PID -> lease key，仅用于日志。
	// 注意：bridge 的本地租约在 shim 存活期间不会过期，残留 shim 会留下“假活租约”，
	// 所以租约不能作为保护性否决；真正的权威信号是 codeg 的 acp-conn 线程。
	LeaseAdapterPIDs map[int]string
}

// ReapSignaler 让单测可以注入信号记录器。
type ReapSignaler interface {
	Kill(pid int, sig syscall.Signal) error
}

type osReapSignaler struct{}

func (osReapSignaler) Kill(pid int, sig syscall.Signal) error { return syscall.Kill(pid, sig) }

// ReapAction 是一个进程级动作，写进日志便于审计。
type ReapAction struct {
	UUID     string `json:"uuid"`
	PID      int    `json:"pid"`
	Comm     string `json:"comm"`
	AgeS     int64  `json:"age_s"`
	Reason   string `json:"reason"`
	Signal   string `json:"signal,omitempty"`
	LeaseKey string `json:"lease_key,omitempty"`
}

// ReapReport 是一次回收的结果。命令层再补 headroom/adapter 计数。
type ReapReport struct {
	CodegPID         int          `json:"codeg_pid"`
	Scanned          int          `json:"scanned"`
	Adapters         int          `json:"adapters"`
	Groups           int          `json:"groups"`
	Active           int          `json:"active"`
	Kept             int          `json:"kept"`
	Eligible         int          `json:"eligible"`
	Killed           int          `json:"killed"`
	Sigkilled        int          `json:"sigkilled"`
	Skipped          int          `json:"skipped"`
	Actions          []ReapAction `json:"actions,omitempty"`
	Warnings         []string     `json:"warnings,omitempty"`
	HeadroomBeforeMB int64        `json:"headroom_before_mb"`
	HeadroomAfterMB  int64        `json:"headroom_after_mb"`
	AdapterBefore    int          `json:"adapter_count_before"`
	AdapterAfter     int          `json:"adapter_count_after"`
	CLIBefore        int          `json:"cli_count_before"`
	CLIAfter         int          `json:"cli_count_after"`
	DryRun           bool         `json:"dry_run"`
	Error            string       `json:"error,omitempty"`
}

type reapProc struct {
	PID        int
	PPID       int
	UID        uint32
	Comm       string
	Argv       []string
	Cgroup     string
	StartTicks uint64
	RawCaller  string
	Caller     string
	Adapter    bool
	Wrapper    bool
	Descendant bool
}

type reapGroup struct {
	UUID              string
	Procs             []*reapProc
	EligiblePIDs      []*reapProc
	AdapterStartTicks uint64
	Active            bool
	Newest            bool
	LeaseKeys         []string
}

type termTarget struct {
	proc   *reapProc
	action ReapAction
	age    int64
}

// DefaultReapStatePath 返回回收状态文件路径。
func DefaultReapStatePath() string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_REAP_STATE")); v != "" {
		return v
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "/tmp/bridge-reap-state.json"
	}
	return filepath.Join(home, ".local", "state", "bridge", "reap-state.json")
}

// DefaultReapDisabledPath 是“一键关闭”开关文件；存在即不执行任何清理。
func DefaultReapDisabledPath() string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_REAP_DISABLED")); v != "" {
		return v
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "/tmp/bridge-reap.disabled"
	}
	return filepath.Join(home, ".local", "state", "bridge", "reaper.disabled")
}

// DefaultReapLogPath 是回收审计日志路径。
func DefaultReapLogPath() string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_REAP_LOG")); v != "" {
		return v
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "/tmp/bridge-reap.log"
	}
	return filepath.Join(home, ".local", "state", "bridge", "reaper.log")
}

func normalizeReapConfig(cfg ReapConfig) ReapConfig {
	if cfg.ProcRoot == "" {
		cfg.ProcRoot = "/proc"
	}
	if cfg.CgroupPath == "" {
		cfg.CgroupPath = DefaultReapCgroup
	}
	if cfg.MinAge <= 0 {
		cfg.MinAge = defaultReapMinAge
	}
	if cfg.KeepNewest < 0 {
		cfg.KeepNewest = 0
	}
	if cfg.Scope == "" {
		cfg.Scope = ReapScopeWrapper
	}
	if cfg.Grace < 0 {
		cfg.Grace = 0
	}
	if cfg.MaxKills == 0 {
		cfg.MaxKills = defaultReapMaxKills
	}
	if cfg.MaxKills < 0 {
		cfg.MaxKills = reapUnlimitedKill
	}
	if cfg.StatePath == "" {
		cfg.StatePath = DefaultReapStatePath()
	}
	if cfg.Now.IsZero() {
		cfg.Now = time.Now()
	}
	if cfg.Signaler == nil {
		cfg.Signaler = osReapSignaler{}
	}
	if cfg.SelfPID == 0 {
		cfg.SelfPID = os.Getpid()
	}
	return cfg
}

// ReapCodegAdapters 扫描 codeg cgroup，回收已断连且超过阈值的 adapter 进程组。
//
// 这是“单次”操作：命令层用 cron/timer 每分钟调用。并发由状态文件 flock 串行化。
func ReapCodegAdapters(cfg ReapConfig) (ReapReport, error) {
	cfg = normalizeReapConfig(cfg)
	rep := ReapReport{DryRun: cfg.DryRun}

	procs, codegPID, codegStart, threads, err := scanReapProcs(cfg.ProcRoot, cfg.CgroupPath)
	if err != nil {
		rep.Error = err.Error()
		return rep, err
	}
	rep.CodegPID = codegPID
	rep.Scanned = len(procs)
	if codegPID == 0 {
		rep.Warnings = append(rep.Warnings, "codeg-server not found in cgroup; nothing to do")
		return rep, nil
	}
	rep.Adapters = countReapAdapters(procs)

	st, unlock, err := loadReapStateLocked(cfg.StatePath, codegPID, codegStart)
	if err != nil {
		rep.Error = err.Error()
		return rep, err
	}
	defer unlock()

	ages, ageOK := reapAges(cfg.ProcRoot, cfg.Now, procs)
	if !ageOK {
		rep.Warnings = append(rep.Warnings, "cannot determine boot time; refusing to kill")
	}
	groups := groupReapProcs(procs, codegPID, threads, cfg, ages)
	rep.Groups = len(groups)
	rep.Warnings = append(rep.Warnings, reapPrefixCollisions(groups)...)

	var eligible []*reapGroup
	for _, g := range groups {
		if g.Active {
			rep.Active++
			rep.Kept++
			st.markActive(g.UUID, g.AdapterStartTicks, cfg.Now)
			continue
		}
		if g.Newest && cfg.KeepNewest > 0 {
			rep.Kept++
			continue
		}
		if len(g.EligiblePIDs) == 0 {
			rep.Kept++
			continue
		}
		if !st.seenActive(g.UUID) && !cfg.BootstrapOrphans {
			// 从没见过它活跃过：可能是本次安装前就存在的孤儿（需要 bootstrap），
			// 也可能是 codeg 升级后线程命名变了。后者绝不能误杀。
			rep.Kept++
			rep.Skipped++
			continue
		}
		eligible = append(eligible, g)
	}

	// 越老越先处理，保证内存压力大时先把最占地方的清掉。
	sort.SliceStable(eligible, func(i, j int) bool {
		return oldestEligibleAge(eligible[i], ages) > oldestEligibleAge(eligible[j], ages)
	})

	remaining := cfg.MaxKills
	var terminated []termTarget
	for _, g := range eligible {
		for _, p := range g.EligiblePIDs {
			rep.Eligible++
			if remaining <= 0 {
				rep.Skipped++
				continue
			}
			if !reapIdentityOK(cfg.ProcRoot, cfg.CgroupPath, p) {
				rep.Skipped++
				continue
			}
			age := int64(ages[p.PID].Seconds())
			action := ReapAction{
				UUID:   g.UUID,
				PID:    p.PID,
				Comm:   reapDisplayName(p),
				AgeS:   age,
				Reason: "disconnected",
			}
			if len(g.LeaseKeys) > 0 {
				action.LeaseKey = strings.Join(g.LeaseKeys, ",")
			}
			if cfg.DryRun {
				action.Signal = "DRY-RUN"
				rep.Actions = append(rep.Actions, action)
				continue
			}
			if err := cfg.Signaler.Kill(p.PID, syscall.SIGTERM); err != nil {
				rep.Warnings = append(rep.Warnings, fmt.Sprintf("SIGTERM %d: %v", p.PID, err))
				rep.Skipped++
				continue
			}
			action.Signal = "TERM"
			rep.Actions = append(rep.Actions, action)
			rep.Killed++
			remaining--
			terminated = append(terminated, termTarget{proc: p, action: action, age: age})
		}
	}

	// SIGTERM 后给 5s 优雅退出；只有存活者才 SIGKILL 兜底。
	if !cfg.DryRun && cfg.Sigkill && len(terminated) > 0 {
		if cfg.Grace > 0 {
			time.Sleep(cfg.Grace)
		}
		for _, t := range terminated {
			if !reapIdentityOK(cfg.ProcRoot, cfg.CgroupPath, t.proc) {
				continue
			}
			if err := cfg.Signaler.Kill(t.proc.PID, syscall.SIGKILL); err != nil {
				rep.Warnings = append(rep.Warnings, fmt.Sprintf("SIGKILL %d: %v", t.proc.PID, err))
				continue
			}
			rep.Sigkilled++
			ka := t.action
			ka.Signal = "KILL"
			ka.AgeS = t.age
			rep.Actions = append(rep.Actions, ka)
		}
	}

	if err := st.save(cfg.StatePath, groups, cfg.Now); err != nil {
		rep.Warnings = append(rep.Warnings, "save reap state: "+err.Error())
	}
	return rep, nil
}

func countReapAdapters(procs []reapProc) int {
	n := 0
	for i := range procs {
		if procs[i].Adapter && procs[i].Caller != "" {
			n++
		}
	}
	return n
}

func oldestEligibleAge(g *reapGroup, ages map[int]time.Duration) time.Duration {
	var out time.Duration
	for _, p := range g.EligiblePIDs {
		if a := ages[p.PID]; a > out {
			out = a
		}
	}
	return out
}

func reapPrefixCollisions(groups []*reapGroup) []string {
	seen := map[string]string{}
	var out []string
	for _, g := range groups {
		if len(g.UUID) < 6 {
			continue
		}
		pref := strings.ToLower(g.UUID[:6])
		if other, ok := seen[pref]; ok && other != g.UUID {
			out = append(out, fmt.Sprintf("connection prefix collision %s: %s / %s（按活跃处理，偏保守）", pref, other, g.UUID))
			continue
		}
		seen[pref] = g.UUID
	}
	return out
}

func reapDisplayName(p *reapProc) string {
	if len(p.Argv) > 0 {
		base := filepath.Base(p.Argv[0])
		if base == "node" && len(p.Argv) > 1 {
			return filepath.Base(p.Argv[1])
		}
		return base
	}
	return p.Comm
}

// scanReapProcs 扫描 /proc 中属于目标 cgroup（含嵌套子 cgroup）的进程，
// 并读取 codeg-server 的 acp-conn 线程集合。
func scanReapProcs(procRoot, cgroup string) ([]reapProc, int, uint64, map[string]bool, error) {
	ents, err := os.ReadDir(procRoot)
	if err != nil {
		return nil, 0, 0, nil, err
	}
	procs := make([]reapProc, 0, len(ents))
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 0 {
			continue
		}
		cg, err := reapCgroupPathAt(procRoot, pid)
		if err != nil || !reapCgroupMatch(cg, cgroup) {
			continue
		}
		argv, err := reapArgvAt(procRoot, pid)
		if err != nil || len(argv) == 0 {
			continue
		}
		ppid, ticks, err := reapStatAt(procRoot, pid)
		if err != nil {
			continue
		}
		uid, err := reapUIDAt(procRoot, pid)
		if err != nil {
			continue
		}
		comm, _ := reapCommAt(procRoot, pid)
		caller, _ := reapCallerAt(procRoot, pid)
		p := reapProc{
			PID:        pid,
			PPID:       ppid,
			UID:        uid,
			Comm:       comm,
			Argv:       argv,
			Cgroup:     cg,
			StartTicks: ticks,
			RawCaller:  caller,
			Caller:     caller,
		}
		p.Adapter = isAdapterArgv(argv)
		p.Wrapper = p.Adapter || isReapWrapperArgv(argv)
		procs = append(procs, p)
	}

	var codeg *reapProc
	for i := range procs {
		p := &procs[i]
		if p.Comm != "codeg-server" && filepath.Base(p.Argv[0]) != "codeg-server" {
			continue
		}
		if codeg == nil {
			codeg = p
			continue
		}
		// 优先选 cgroup 的根进程（PPID=1），否则选更老的。
		if codeg.PPID != 1 && p.PPID == 1 {
			codeg = p
			continue
		}
		if codeg.PPID == p.PPID && p.StartTicks < codeg.StartTicks {
			codeg = p
		}
	}
	if codeg == nil {
		return procs, 0, 0, nil, nil
	}

	threads := map[string]bool{}
	taskDir := filepath.Join(procRoot, strconv.Itoa(codeg.PID), "task")
	tents, err := os.ReadDir(taskDir)
	if err != nil {
		// 读不到 codeg 的线程 = 无法证明谁活跃，必须 fail-closed。
		return nil, 0, 0, nil, fmt.Errorf("read codeg threads: %w", err)
	}
	for _, e := range tents {
		raw, err := os.ReadFile(filepath.Join(taskDir, e.Name(), "comm"))
		if err != nil {
			continue
		}
		name := strings.TrimSpace(string(raw))
		if m := reapThreadRe.FindStringSubmatch(name); m != nil {
			threads[strings.ToLower(m[1])] = true
		}
	}

	// 环境变量被清空的子进程，按父链继承最近的 CODEG_CLI_CALLER。
	byPID := make(map[int]*reapProc, len(procs))
	for i := range procs {
		byPID[procs[i].PID] = &procs[i]
	}
	for i := range procs {
		p := &procs[i]
		if p.Caller != "" {
			continue
		}
		cur := p
		for hop := 0; hop < reapIdentityHopLimit && cur.PPID > 1; hop++ {
			parent, ok := byPID[cur.PPID]
			if !ok {
				break
			}
			if parent.Caller != "" {
				p.Caller = parent.Caller
				break
			}
			cur = parent
		}
	}

	// 标记 wrapper 的后代（tree scope 用）。
	children := map[int][]int{}
	for i := range procs {
		children[procs[i].PPID] = append(children[procs[i].PPID], procs[i].PID)
	}
	desc := map[int]bool{}
	var mark func(int)
	mark = func(pid int) {
		for _, c := range children[pid] {
			if desc[c] {
				continue
			}
			desc[c] = true
			mark(c)
		}
	}
	for i := range procs {
		if procs[i].Wrapper {
			mark(procs[i].PID)
		}
	}
	for i := range procs {
		procs[i].Descendant = desc[procs[i].PID] || procs[i].Wrapper
	}

	return procs, codeg.PID, codeg.StartTicks, threads, nil
}

func groupReapProcs(procs []reapProc, codegPID int, threads map[string]bool, cfg ReapConfig, ages map[int]time.Duration) []*reapGroup {
	protected := map[int]bool{codegPID: true, cfg.SelfPID: true}
	for _, pid := range cfg.ProtectPIDs {
		protected[pid] = true
	}
	byPID := make(map[int]*reapProc, len(procs))
	for i := range procs {
		byPID[procs[i].PID] = &procs[i]
	}
	// 保护自己（回收器）的祖先链。
	for pid := cfg.SelfPID; pid > 1; {
		p := byPID[pid]
		if p == nil || p.PPID <= 1 {
			break
		}
		protected[p.PPID] = true
		pid = p.PPID
	}

	newest := newestAdapterUUIDs(procs, cfg.KeepNewest)
	selfUID := uint32(os.Geteuid())

	groups := map[string]*reapGroup{}
	var order []string
	for i := range procs {
		p := &procs[i]
		if p.Caller == "" || p.PID == codegPID || protected[p.PID] {
			continue
		}
		managed := p.Wrapper
		if cfg.Scope == ReapScopeTree {
			managed = p.Wrapper || p.Descendant
		}
		if !managed {
			continue
		}
		g := groups[p.Caller]
		if g == nil {
			g = &reapGroup{UUID: p.Caller}
			groups[p.Caller] = g
			order = append(order, p.Caller)
		}
		g.Procs = append(g.Procs, p)
	}

	sort.Strings(order)
	out := make([]*reapGroup, 0, len(order))
	for _, uuid := range order {
		g := groups[uuid]
		if len(uuid) >= 6 && threads[strings.ToLower(uuid[:6])] {
			g.Active = true
		}
		g.Newest = newest[uuid]
		for _, p := range g.Procs {
			if p.Adapter && p.StartTicks > g.AdapterStartTicks {
				g.AdapterStartTicks = p.StartTicks
			}
			if key, ok := cfg.LeaseAdapterPIDs[p.PID]; ok && p.Adapter {
				g.LeaseKeys = append(g.LeaseKeys, key)
			}
			if ages == nil {
				continue
			}
			age, ok := ages[p.PID]
			if !ok || age < cfg.MinAge {
				continue
			}
			if p.UID != selfUID {
				continue
			}
			g.EligiblePIDs = append(g.EligiblePIDs, p)
		}
		out = append(out, g)
	}
	return out
}

// newestAdapterUUIDs 返回最新创建的 N 个 adapter 所在连接 UUID。
func newestAdapterUUIDs(procs []reapProc, n int) map[string]bool {
	out := map[string]bool{}
	if n <= 0 {
		return out
	}
	type cand struct {
		uuid  string
		ticks uint64
		pid   int
	}
	var cs []cand
	for i := range procs {
		p := &procs[i]
		if p.Adapter && p.Caller != "" {
			cs = append(cs, cand{uuid: p.Caller, ticks: p.StartTicks, pid: p.PID})
		}
	}
	sort.SliceStable(cs, func(i, j int) bool {
		if cs[i].ticks != cs[j].ticks {
			return cs[i].ticks > cs[j].ticks
		}
		return cs[i].pid > cs[j].pid
	})
	for _, c := range cs {
		if out[c.uuid] {
			continue
		}
		out[c.uuid] = true
		if len(out) >= n {
			break
		}
	}
	return out
}

func reapAges(procRoot string, now time.Time, procs []reapProc) (map[int]time.Duration, bool) {
	btime, ok := reapBootTime(procRoot, now)
	if !ok {
		return nil, false
	}
	ages := make(map[int]time.Duration, len(procs))
	for i := range procs {
		p := &procs[i]
		start := int64(p.StartTicks) / reapClockTicks
		age := now.Unix() - btime - start
		if age < 0 {
			age = 0
		}
		ages[p.PID] = time.Duration(age) * time.Second
	}
	return ages, true
}

func reapBootTime(procRoot string, now time.Time) (int64, bool) {
	if raw, err := os.ReadFile(filepath.Join(procRoot, "stat")); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			if strings.HasPrefix(line, "btime ") {
				v, err := strconv.ParseInt(strings.TrimSpace(strings.TrimPrefix(line, "btime ")), 10, 64)
				if err == nil && v > 0 {
					return v, true
				}
			}
		}
	}
	if raw, err := os.ReadFile(filepath.Join(procRoot, "uptime")); err == nil {
		fields := strings.Fields(string(raw))
		if len(fields) > 0 {
			up, err := strconv.ParseFloat(fields[0], 64)
			if err == nil && up >= 0 {
				return now.Unix() - int64(up), true
			}
		}
	}
	return 0, false
}

// reapIdentityOK 在真正发信号前重新核对 PID 身份，防 PID 复用。
func reapIdentityOK(procRoot, cgroup string, p *reapProc) bool {
	cg, err := reapCgroupPathAt(procRoot, p.PID)
	if err != nil || !reapCgroupMatch(cg, cgroup) {
		return false
	}
	ticks, ok := procStartTicksAt(procRoot, p.PID)
	if !ok || ticks != p.StartTicks {
		return false
	}
	uid, err := reapUIDAt(procRoot, p.PID)
	if err != nil || uid != uint32(os.Geteuid()) {
		return false
	}
	if p.RawCaller != "" {
		caller, _ := reapCallerAt(procRoot, p.PID)
		if caller != p.RawCaller {
			return false
		}
	}
	return true
}

func reapCgroupMatch(got, want string) bool {
	got = strings.Trim(got, "/")
	want = strings.Trim(want, "/")
	return got == want || strings.HasPrefix(got, want+"/")
}

func reapCgroupPathAt(procRoot string, pid int) (string, error) {
	raw, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "cgroup"))
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, "0::") {
			return strings.TrimPrefix(strings.TrimSpace(strings.TrimPrefix(line, "0::")), "/"), nil
		}
	}
	return "", nil
}

func reapArgvAt(procRoot string, pid int) ([]string, error) {
	raw, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "cmdline"))
	if err != nil {
		return nil, err
	}
	raw = trimNul(raw)
	if len(raw) == 0 {
		return nil, nil
	}
	return strings.Split(string(raw), "\x00"), nil
}

func reapCommAt(procRoot string, pid int) (string, error) {
	raw, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "comm"))
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(raw)), nil
}

func reapStatAt(procRoot string, pid int) (int, uint64, error) {
	raw, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "stat"))
	if err != nil {
		return 0, 0, err
	}
	i := strings.LastIndexByte(string(raw), ')')
	if i < 0 {
		return 0, 0, errors.New("bad stat: no comm")
	}
	fields := strings.Fields(string(raw[i+1:]))
	if len(fields) < 20 {
		return 0, 0, errors.New("bad stat: short")
	}
	ppid, _ := strconv.Atoi(fields[1])
	ticks, _ := strconv.ParseUint(fields[19], 10, 64)
	return ppid, ticks, nil
}

func reapUIDAt(procRoot string, pid int) (uint32, error) {
	raw, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "status"))
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, "Uid:") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				v, err := strconv.ParseUint(fields[1], 10, 32)
				if err == nil {
					return uint32(v), nil
				}
			}
		}
	}
	return 0, errors.New("no Uid in status")
}

func reapCallerAt(procRoot string, pid int) (string, error) {
	raw, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "environ"))
	if err != nil {
		return "", err
	}
	for _, kv := range strings.Split(string(raw), "\x00") {
		if strings.HasPrefix(kv, reapCallerEnv+"=") {
			v := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(kv, reapCallerEnv+"=")))
			if reapUUIDRe.MatchString(v) {
				return v, nil
			}
			return "", nil
		}
	}
	return "", nil
}

func isReapWrapperArgv(argv []string) bool {
	if isAdapterArgv(argv) {
		return true
	}
	if len(argv) == 0 {
		return false
	}
	switch filepath.Base(argv[0]) {
	case "claude", "claude-real", "pi", "bridge", "codeg-mcp":
		return true
	}
	return false
}

// ---- 状态文件 ----

type reapState struct {
	Version         int                      `json:"version"`
	CodegPID        int                      `json:"codeg_pid"`
	CodegStartTicks uint64                   `json:"codeg_start_ticks"`
	UpdatedAt       int64                    `json:"updated_at"`
	Connections     map[string]reapStateConn `json:"connections"`
}

type reapStateConn struct {
	FirstSeen         int64  `json:"first_seen"`
	LastActive        int64  `json:"last_active"`
	AdapterStartTicks uint64 `json:"adapter_start_ticks,omitempty"`
}

func loadReapStateLocked(path string, codegPID int, codegStart uint64) (*reapState, func(), error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, func() {}, err
	}
	lock, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, func() {}, err
	}
	if err := flockTimeout(lock, syscall.LOCK_EX, 2*time.Second); err != nil {
		lock.Close()
		return nil, func() {}, err
	}
	unlock := func() {
		_ = syscall.Flock(int(lock.Fd()), syscall.LOCK_UN)
		_ = lock.Close()
	}

	st := &reapState{Version: reapStateVersion, Connections: map[string]reapStateConn{}}
	raw, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		unlock()
		return nil, func() {}, err
	}
	if err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		if err := json.Unmarshal(raw, st); err != nil {
			unlock()
			return nil, func() {}, fmt.Errorf("parse reap state %s: %w", path, err)
		}
	}
	if st.Version != reapStateVersion || st.CodegPID != codegPID || st.CodegStartTicks != codegStart {
		// codeg 重启后旧子进程一定随 cgroup 一起没了；清空状态，重新观察。
		st = &reapState{
			Version:         reapStateVersion,
			CodegPID:        codegPID,
			CodegStartTicks: codegStart,
			Connections:     map[string]reapStateConn{},
		}
	}
	if st.Connections == nil {
		st.Connections = map[string]reapStateConn{}
	}
	return st, unlock, nil
}

func (s *reapState) markActive(uuid string, adapterStart uint64, now time.Time) {
	c, ok := s.Connections[uuid]
	if !ok {
		c.FirstSeen = now.Unix()
	}
	c.LastActive = now.Unix()
	if adapterStart > c.AdapterStartTicks {
		c.AdapterStartTicks = adapterStart
	}
	s.Connections[uuid] = c
}

func (s *reapState) seenActive(uuid string) bool {
	c, ok := s.Connections[uuid]
	return ok && c.LastActive > 0
}

func (s *reapState) save(path string, groups []*reapGroup, now time.Time) error {
	s.Version = reapStateVersion
	s.UpdatedAt = now.Unix()

	present := map[string]bool{}
	for _, g := range groups {
		present[g.UUID] = true
	}
	// 清理长期不出现的连接，防止状态文件无限增长。
	for uuid, c := range s.Connections {
		if present[uuid] {
			continue
		}
		if now.Unix()-c.LastActive > int64(reapStateTTL.Seconds()) {
			delete(s.Connections, uuid)
		}
	}
	if len(s.Connections) > reapStateMaxEntries {
		type kv struct {
			uuid string
			last int64
		}
		var all []kv
		for uuid, c := range s.Connections {
			all = append(all, kv{uuid, c.LastActive})
		}
		sort.Slice(all, func(i, j int) bool { return all[i].last > all[j].last })
		keep := map[string]reapStateConn{}
		for i := 0; i < reapStateMaxEntries && i < len(all); i++ {
			keep[all[i].uuid] = s.Connections[all[i].uuid]
		}
		s.Connections = keep
	}

	raw, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".reap-state-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}
