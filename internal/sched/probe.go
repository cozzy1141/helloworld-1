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
	ScanErr    string
}

// SnapshotLocal 采集本机账本。cgroupPath 为空时用当前进程的 cgroup。
func SnapshotLocal(cgroupPath string) LocalUsage {
	u := LocalUsage{
		Cgroup:     sysprobe.ReadCgroup(cgroupPath),
		MemAvailMB: sysprobe.MemAvailableMB(),
		Load1:      sysprobe.Load1(),
		CPU:        runtime.NumCPU(),
	}
	if u.Cgroup.Path == "" && cgroupPath == "" {
		u.Cgroup.Path = sysprobe.SelfCgroupPath()
	}
	scanProcs(&u, u.Cgroup.Path)
	return u
}

// HeadroomMB 返回本机还能安全使用的内存：
// min(cgroup 到 high 的余量, MemAvailable - 调用方传入的 reserve)。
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
func scanProcs(u *LocalUsage, cgroupPath string) {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		u.ScanErr = err.Error()
		return
	}
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 0 {
			continue
		}
		if cgroupPath != "" {
			cg, err := procCgroupPath(pid)
			if err != nil || cg != cgroupPath {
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
