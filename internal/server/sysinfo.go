package server

import (
	"bufio"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"

	"github.com/stickland1101/bridge/internal/proto"
)

// SysInfo 是执行端的主机画像（定义在 proto，与 client 共用）。
type SysInfo = proto.SysInfo

// CollectSysInfo 采集本机画像。diskPath 用于磁盘占用（通常是 /work 所在分区）。
// 任何单项读取失败都不报错：监控数据缺一项也比整个接口 500 强。
func CollectSysInfo(name, diskPath string) SysInfo {
	if diskPath == "" {
		diskPath = "/"
	}
	si := SysInfo{OK: true, Name: name, Host: hostname(), DiskPath: diskPath, CPU: runtime.NumCPU()}

	if raw, err := os.ReadFile("/proc/uptime"); err == nil {
		si.UptimeS = int64(parseUptime(string(raw)))
	}
	if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
		si.Load1, si.Load5, si.Load15 = parseLoadavg(string(raw))
	}
	if raw, err := os.ReadFile("/proc/meminfo"); err == nil {
		m := parseMeminfo(string(raw))
		si.MemTotalM = m.totalKB / 1024
		si.MemAvailM = m.availKB / 1024
		si.SwapTotal = m.swapTotalKB / 1024
		si.SwapUsedM = (m.swapTotalKB - m.swapFreeKB) / 1024
		if m.totalKB > 0 {
			used := m.totalKB - m.availKB
			si.MemUsedP = round1(float64(used) * 100 / float64(m.totalKB))
		}
	}
	if total, used, ok := diskUsage(diskPath); ok {
		si.DiskTotal = total / (1 << 20)
		si.DiskUsed = used / (1 << 20)
		if total > 0 {
			si.DiskUsedP = round1(float64(used) * 100 / float64(total))
		}
	}
	si.Procs = countProcs()
	return si
}

type memStat struct {
	totalKB, availKB        int64
	swapTotalKB, swapFreeKB int64
}

// parseMeminfo 解析 /proc/meminfo（单位 kB）。
func parseMeminfo(text string) memStat {
	var m memStat
	sc := bufio.NewScanner(strings.NewReader(text))
	for sc.Scan() {
		key, rest, ok := strings.Cut(sc.Text(), ":")
		if !ok {
			continue
		}
		n, err := strconv.ParseInt(strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(rest), "kB")), 10, 64)
		if err != nil {
			continue
		}
		switch key {
		case "MemTotal":
			m.totalKB = n
		case "MemAvailable":
			m.availKB = n
		case "SwapTotal":
			m.swapTotalKB = n
		case "SwapFree":
			m.swapFreeKB = n
		}
	}
	return m
}

// parseUptime 解析 /proc/uptime 的第一列（秒）。
func parseUptime(text string) float64 {
	f := strings.Fields(text)
	if len(f) == 0 {
		return 0
	}
	v, _ := strconv.ParseFloat(f[0], 64)
	return v
}

// parseLoadavg 解析 /proc/loadavg 的前三列。
func parseLoadavg(text string) (float64, float64, float64) {
	f := strings.Fields(text)
	get := func(i int) float64 {
		if i >= len(f) {
			return 0
		}
		v, _ := strconv.ParseFloat(f[i], 64)
		return v
	}
	return get(0), get(1), get(2)
}

// diskUsage 返回目标路径所在分区的 (总量, 已用) 字节数。
func diskUsage(path string) (int64, int64, bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0, false
	}
	bs := int64(st.Bsize)
	total := int64(st.Blocks) * bs
	free := int64(st.Bavail) * bs
	return total, total - free, true
}

// countProcs 数 /proc 下的数字目录，等价于当前可调度进程数。
func countProcs() int {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return 0
	}
	n := 0
	for _, e := range ents {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		if name[0] < '0' || name[0] > '9' {
			continue
		}
		if _, err := strconv.Atoi(name); err == nil {
			n++
		}
	}
	return n
}

func round1(v float64) float64 {
	return float64(int64(v*10+0.5)) / 10
}

// handleSysInfo 返回执行端主机画像（与 exec/fs 同一套 HMAC 保护）。
func (s *Server) handleSysInfo(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	path := "/"
	if len(s.cfg.AllowedRoots) > 0 {
		path = s.cfg.AllowedRoots[0]
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, CollectSysInfo(s.cfg.Name, path))
}
