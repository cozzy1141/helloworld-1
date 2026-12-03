package sched

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/stickland1101/bridge/internal/sysprobe"
)

// LocalUsage 是控制面本机的实时资源账本。
type LocalUsage struct {
	Cgroup       sysprobe.CgroupStats
	MemAvailMB   int64
	Load1        float64
	CPU          int
	AdapterCount int   // node adapter 数量（每个会话一个）
	AdapterMB    int64 // adapter + shim 的 RSS 合计
	CLICount     int   // 本地 agent CLI 数量
	CLIMB        int64
	// CLIByAgent 按 agent 类别（claude/pi）分开计数。本地名额是「每个 agent
	// 各自一个」：全局总数会让一个 pi 会话把 claude 的名额吃掉，于是 pin:local
	// 的 claude 会话永远排不上，最后以 code=1 死掉（ACP 只看到进程退出）。
	CLIByAgent map[string]int
	// ScanFilter 记录 scanProcs 用的过滤口径：cgroup 路径，或"全机"。
	// 排障时要能区分"cgroup 里确实没有 agent"和"过滤口径把进程筛掉了"。
	ScanFilter string
	ScanErr    string
	// ScanFailed 仅表示 /proc 扫描本身失败（不是 cgroup 口径回退的提醒）。
	ScanFailed bool
	// Adapters 是本次扫描到的 adapter 进程明细（年龄 + RSS），供平台期
	// 账本使用；AdapterCount/AdapterMB 的旧口径不变。
	Adapters []AdapterProc
}

// SnapshotLocal 采集本机账本。cgroupPath 为空时自动解析当前进程的 cgroup。
//
// 这里不再用 "Path == \"\"" 判断"没解析出来"：根 cgroup 的 Path 是 "/"，
// 是否读到由 Cgroup.Readable() 决定。读不到时 scanProcs 退回全机计数，
// 准入退回宿主内存（见 HeadroomMB），两条路都不把"未知"当成"0"。
func SnapshotLocal(cgroupPath string) LocalUsage {
	u := LocalUsage{
		Cgroup:     sysprobe.ReadCgroup(cgroupPath),
		MemAvailMB: sysprobe.MemAvailableMB(),
		Load1:      sysprobe.Load1(),
		CPU:        runtime.NumCPU(),
	}
	scanProcs(&u, u.Cgroup)
	return u
}

// HeadroomMB 返回本机还能安全使用的内存：
// min(cgroup 到 high 的余量, MemAvailable - 调用方传入的 reserve)。
//
// cgroup 读不到或没有设置 high/max 时 cg < 0，只用宿主 MemAvailable；
// 反过来宿主读不到时用 cgroup。两者都拿不到返回 -1（未知），调用方必须
// 把它当成"不能确认有余量"，而不是"没有约束、随便放行"。
func (u LocalUsage) HeadroomMB(reserveMB int64) int64 {
	cg := u.Cgroup.HeadroomMB()
	host := int64(-1)
	if u.MemAvailMB > 0 {
		host = u.MemAvailMB - reserveMB
		if host < 0 {
			host = 0
		}
	}
	switch {
	case cg < 0:
		return host
	case host < 0:
		return cg
	case cg < host:
		return cg
	default:
		return host
	}
}

// scanProcs 统计同一 cgroup 里的 adapter 与 CLI。
// 这是“本地名额”的兜底：非 bridge 启动的 agent 也会被看见。
//
// 过滤口径（2026-11-26 修复）：
//   - cgroup 读到了：只数同一 cgroup 的进程。
//   - cgroup 读不到（Unknown）：退回全机计数，并在 ScanErr 里注明。
//     绝不能因为"读不到 cgroup"就把所有进程筛掉——那会显示 adapters=0，
//     让 MaxLocalCLI 的门多放一个会话进来（当时 1 个 acp-remote 在跑却
//     显示 0）。
//
// 根 cgroup（"/"）与普通 cgroup 用同一个归一函数比较，避免 "/" vs ""
// 的口径错位。
func scanProcs(u *LocalUsage, cg sysprobe.CgroupStats) {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		u.ScanErr = err.Error()
		u.ScanFailed = true
		return
	}
	filter := ""
	allProcs := false
	if cg.Readable() {
		filter = sysprobe.NormalizeCgroupPath(cg.Path)
		u.ScanFilter = filter
	} else {
		allProcs = true
		u.ScanFilter = "全机（cgroup 未知：" + cg.Unknown + "）"
		u.ScanErr = "cgroup 读不到，进程计数退回全机口径：" + cg.Unknown
	}
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 0 {
			continue
		}
		if !allProcs {
			got, err := procCgroupPath(pid)
			if err != nil || sysprobe.NormalizeCgroupPath(got) != filter {
				continue
			}
		}
		argv, err := procArgv(pid)
		if err != nil || len(argv) == 0 {
			continue
		}
		rss := procRSSMB(pid)
		switch {
		case isAdapterArgv(argv):
			u.AdapterCount++
			u.AdapterMB += rss
			ticks, _ := procStartTicks(pid)
			u.Adapters = append(u.Adapters, AdapterProc{
				PID: pid, StartTicks: ticks, AgeS: procAgeSeconds(pid, ticks), RSSMB: rss,
			})
		case isShimArgv(argv):
			// shim 是远端会话在本地的常驻部分，计入 adapter 预算。
			u.AdapterMB += rss
		case agentCLIClass(argv[0]) != "":
			cls := agentCLIClass(argv[0])
			u.CLICount++
			u.CLIMB += rss
			if u.CLIByAgent == nil {
				u.CLIByAgent = map[string]int{}
			}
			u.CLIByAgent[cls]++
		}
	}
}

// CLIFor 返回指定 agent 类别的本机 CLI 数量。
// 没有分类信息时（扫描失败、老数据）退回总数：宁可变严，也不放飞名额。
func (u LocalUsage) CLIFor(agent string) int {
	if u.CLIByAgent != nil {
		return u.CLIByAgent[agent]
	}
	return u.CLICount
}

// isAdapterArgv 只看可执行名：claude CLI 的路径里也含 claude-agent-acp，
// 按整条 cmd 匹配会把 CLI 误记成 adapter。acp-remote 是远端 adapter 的
// 本地代理进程，同样计为 adapter（进清理分组、计入 adapter 预算）。
func isAdapterArgv(argv []string) bool {
	for i := 0; i < len(argv) && i < 2; i++ {
		switch filepath.Base(argv[i]) {
		case "claude-agent-acp", "pi-acp", "acp-remote":
			return true
		}
	}
	return false
}

func isShimArgv(argv []string) bool {
	if len(argv) == 0 || filepath.Base(argv[0]) != "bridge" {
		return false
	}
	for _, a := range argv[1:] {
		if a == "shim" || a == "--mode" {
			return true
		}
	}
	return false
}

// agentCLIClass 把可执行名归到 agent 类别；空串表示不是 agent CLI。
func agentCLIClass(argv0 string) string {
	switch filepath.Base(argv0) {
	case "claude", "claude-real":
		return "claude"
	case "pi":
		return "pi"
	}
	return ""
}

func isAgentCLI(argv0 string) bool {
	return agentCLIClass(argv0) != ""
}

func procCgroupPath(pid int) (string, error) {
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cgroup")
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

func procArgv(pid int) ([]string, error) {
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	if err != nil {
		return nil, err
	}
	raw = trimNul(raw)
	if len(raw) == 0 {
		return nil, nil
	}
	return strings.Split(string(raw), "\x00"), nil
}

func trimNul(b []byte) []byte {
	for len(b) > 0 && b[len(b)-1] == 0 {
		b = b[:len(b)-1]
	}
	return b
}

func procRSSMB(pid int) int64 {
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/statm")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(raw))
	if len(fields) < 2 {
		return 0
	}
	pages, err := strconv.ParseInt(fields[1], 10, 64)
	if err != nil || pages <= 0 {
		return 0
	}
	return pages * int64(os.Getpagesize()) / (1 << 20)
}

// procStartTicks 读取 /proc/<pid>/stat 的 starttime（字段 22）。
// 返回 0,false 表示进程不存在或解析失败。
func procStartTicks(pid int) (uint64, bool) {
	return procStartTicksAt("/proc", pid)
}

// procAgeSeconds 用 /proc/uptime 减进程 starttime 得到年龄。
// USER_HZ 在 Linux 上固定为 100（starttime 的单位）；读不到时返回 -1，
// 由账本回退到 FirstSeen。
func procAgeSeconds(pid int, ticks uint64) float64 {
	if ticks == 0 {
		return -1
	}
	raw, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return -1
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return -1
	}
	up, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return -1
	}
	age := up - float64(ticks)/100.0
	if age < 0 {
		return 0
	}
	return age
}

func procStartTicksAt(procRoot string, pid int) (uint64, bool) {
	raw, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "stat"))
	if err != nil {
		return 0, false
	}
	i := strings.LastIndexByte(string(raw), ')')
	if i < 0 {
		return 0, false
	}
	fields := strings.Fields(string(raw[i+1:]))
	// comm 之后：state 是 fields[0]，starttime 是第 20 个字段（fields[19]）。
	if len(fields) < 20 {
		return 0, false
	}
	v, err := strconv.ParseUint(fields[19], 10, 64)
	if err != nil {
		return 0, false
	}
	return v, true
}

// pidAlive 校验 PID 存活且 starttime 一致，避免 PID 复用把死租约当成活的。
func pidAlive(pid int, startTicks uint64) bool {
	if pid <= 0 {
		return false
	}
	got, ok := procStartTicks(pid)
	if !ok {
		return false
	}
	if startTicks == 0 {
		return true
	}
	return got == startTicks
}

// SelfStartTicks 返回当前进程的 starttime，用于写租约。
func SelfStartTicks() uint64 {
	v, _ := procStartTicks(os.Getpid())
	return v
}
