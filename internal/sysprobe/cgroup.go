// Package sysprobe 的 cgroup v2 读取。
//
// 控制面与执行端都以 systemd service 运行，agent 子进程继承 service 的
// cgroup。**只读 /proc/meminfo 不够**：MemoryHigh 节流、MemoryMax 触顶、
// PSI 压力都只体现在 cgroup 文件里。调度器的本地/远端准入必须以这里为准。
//
// 只读、无副作用；文件不存在或字段缺失时返回零值，不报错——旧内核/旧容器
// 里 cgroup 可能不完整，监控缺一项比拒绝会话好。
package sysprobe

import (
	"bufio"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// CgroupStats 是一个 cgroup v2 的内存快照。
type CgroupStats struct {
	Path           string  // 相对 /sys/fs/cgroup 的路径，如 system.slice/codeg.service
	CurrentMB      int64   // memory.current
	WorkingMB      int64   // anon + kernel：真实工作集，不含可回收 page cache
	HighMB         int64   // memory.high；0 表示未设置（infinity）
	MaxMB          int64   // memory.max；0 表示未设置（infinity）
	HighEvents     uint64  // memory.events high：累计被节流次数
	MaxEvents      uint64  // memory.events max：累计触顶次数
	OOMKills       uint64  // memory.events oom_kill
	PressureFull10 float64 // memory.pressure full avg10（百分比）
	PressureSome10 float64 // memory.pressure some avg10
}

var (
	cgRootOnce sync.Once
	cgRoot     = "/sys/fs/cgroup"
)

// CgroupRoot 返回 cgroup v2 挂载点。
func CgroupRoot() string {
	cgRootOnce.Do(func() {
		if v := os.Getenv("BRIDGE_CGROUP_ROOT"); v != "" {
			cgRoot = v
			return
		}
		if _, err := os.Stat("/sys/fs/cgroup/cgroup.controllers"); err == nil {
			cgRoot = "/sys/fs/cgroup"
			return
		}
		// cgroup v1 或非 Linux：保留默认路径，读取失败自然返回零值。
	})
	return cgRoot
}

// SelfCgroupPath 读取当前进程所属的 cgroup v2 路径（相对 cgroup 根）。
// 例如 0::/system.slice/codeg.service -> system.slice/codeg.service。
// 读不到返回空串。
func SelfCgroupPath() string {
	return selfCgroupPath("/proc/self/cgroup")
}

func selfCgroupPath(procFile string) string {
	raw, err := os.ReadFile(procFile)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(raw), "\n") {
		// cgroup v2 统一层级固定是 0::<path>。
		if !strings.HasPrefix(line, "0::") {
			continue
		}
		p := strings.TrimSpace(strings.TrimPrefix(line, "0::"))
		return strings.TrimPrefix(p, "/")
	}
	return ""
}

// ReadCgroup 读取指定 cgroup。path 为空时用当前进程的 cgroup。
// 任何单项读取失败都只是该字段为零，不返回错误。
func ReadCgroup(path string) CgroupStats {
	return ReadCgroupAt(CgroupRoot(), path)
}

// ReadCgroupAt 是 ReadCgroup 的可注入版本（测试用假 cgroup 树）。
func ReadCgroupAt(root, path string) CgroupStats {
	if path == "" {
		path = SelfCgroupPath()
	}
	st := CgroupStats{Path: path}
	if path == "" {
		return st
	}
	dir := filepath.Join(root, path)
	st.CurrentMB = readMemMB(filepath.Join(dir, "memory.current"))
	st.HighMB = readMemMB(filepath.Join(dir, "memory.high"))
	st.MaxMB = readMemMB(filepath.Join(dir, "memory.max"))
	st.WorkingMB = readWorkingMB(filepath.Join(dir, "memory.stat"))
	high, max, oom := readMemEvents(filepath.Join(dir, "memory.events"))
	st.HighEvents, st.MaxEvents, st.OOMKills = high, max, oom
	st.PressureSome10, st.PressureFull10 = readPressure(filepath.Join(dir, "memory.pressure"))
	return st
}

// HeadroomMB 返回距离 memory.high（未设置则 memory.max）还有多少 MB。
// 两者都没设置时返回 -1，表示"没有 cgroup 约束"。
func (c CgroupStats) HeadroomMB() int64 {
	limit := c.HighMB
	if limit <= 0 {
		limit = c.MaxMB
	}
	if limit <= 0 {
		return -1
	}
	h := limit - c.WorkingMB
	if h < 0 {
		return 0
	}
	return h
}

func readMemMB(path string) int64 {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	s := strings.TrimSpace(string(raw))
	if s == "max" || s == "" {
		return 0
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n <= 0 {
		return 0
	}
	return n / (1 << 20)
}

// readWorkingMB 用 anon + kernel 作为工作集。
//
// memory.current 含 page cache：控制面刚从 git/大文件读到的东西会让它虚高，
// 但那些页是可回收的，不该阻止一个新的 agent 会话。anon + kernel 才是
// 真正需要驻留、会触发 MemoryHigh 的部分。
func readWorkingMB(path string) int64 {
	f, err := os.Open(path)
	if err != nil {
		return 0
	}
	defer f.Close()
	var anon, kernel int64
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		key, rest, ok := strings.Cut(sc.Text(), " ")
		if !ok {
			continue
		}
		n, err := strconv.ParseInt(strings.TrimSpace(rest), 10, 64)
		if err != nil {
			continue
		}
		switch key {
		case "anon":
			anon = n
		case "kernel":
			kernel = n
		}
	}
	return (anon + kernel) / (1 << 20)
}

func readMemEvents(path string) (high, max, oom uint64) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, 0, 0
	}
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 {
			continue
		}
		v, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			continue
		}
		switch fields[0] {
		case "high":
			high = v
		case "max":
			max = v
		case "oom_kill":
			oom = v
		}
	}
	return high, max, oom
}

// readPressure 解析 PSI 的 some/full avg10。
func readPressure(path string) (some, full float64) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, 0
	}
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		var v float64
		for _, f := range fields[1:] {
			if s, ok := strings.CutPrefix(f, "avg10="); ok {
				v, _ = strconv.ParseFloat(s, 64)
			}
		}
		switch fields[0] {
		case "some":
			some = v
		case "full":
			full = v
		}
	}
	return some, full
}

// MemAvailableMB 读 /proc/meminfo 的 MemAvailable。
func MemAvailableMB() int64 {
	return memAvailableMB("/proc/meminfo")
}

// MemTotalMB 读 /proc/meminfo 的 MemTotal。
func MemTotalMB() int64 {
	return memInfoMB("/proc/meminfo", "MemTotal:")
}

func memAvailableMB(path string) int64 {
	return memInfoMB(path, "MemAvailable:")
}

func memInfoMB(path, key string) int64 {
	f, err := os.Open(path)
	if err != nil {
		return 0
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, key) {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			return 0
		}
		kb, err := strconv.ParseInt(fields[1], 10, 64)
		if err != nil {
			return 0
		}
		return kb / 1024
	}
	return 0
}

// Load1 读 /proc/loadavg 的 1 分钟负载。
func Load1() float64 {
	raw, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return 0
	}
	v, _ := strconv.ParseFloat(fields[0], 64)
	return v
}
