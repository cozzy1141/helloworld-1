package dynconc

import (
	"os"
	"strconv"
	"strings"

	"github.com/stickland1101/bridge/internal/fsinfo"
)

// collectControl reads control-plane pressure from /proc and statfs. Paths are
// injectable so tests are deterministic and never depend on the host load.
func (c *Collector) collectControl() ControlMetrics {
	out := ControlMetrics{Source: SourceProc, Status: StatusUnknown, ObservedAtMS: c.nowMS()}
	memPath := c.MeminfoPath
	if memPath == "" {
		memPath = "/proc/meminfo"
	}
	if raw, err := os.ReadFile(memPath); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 2 || fields[0] != "MemAvailable:" {
				continue
			}
			if kb, err := strconv.ParseInt(fields[1], 10, 64); err == nil {
				out.MemAvailableMB = ptrInt64(kb / 1024)
			}
		}
	}
	loadPath := c.LoadavgPath
	if loadPath == "" {
		loadPath = "/proc/loadavg"
	}
	if raw, err := os.ReadFile(loadPath); err == nil {
		fields := strings.Fields(string(raw))
		if len(fields) > 0 {
			if f, err := strconv.ParseFloat(fields[0], 64); err == nil {
				out.Load1 = ptrFloat(f)
			}
		}
	}
	dfPath := c.DFPath
	if dfPath == "" {
		// No POSIX root default: "." is the volume the process runs on
		// (Linux control plane, Windows drive, macOS volume alike).
		dfPath = "."
	}
	if total, used, ok := fsinfo.DiskUsage(dfPath); ok {
		out.DFFreeBytes = ptrInt64(total - used)
	}
	known := 0
	if out.MemAvailableMB != nil {
		known++
	}
	if out.Load1 != nil {
		known++
	}
	if out.DFFreeBytes != nil {
		known++
	}
	switch known {
	case 3:
		out.Status = StatusOK
	case 0:
		out.Status = StatusUnknown
	default:
		out.Status = StatusPartial
	}
	return out
}
