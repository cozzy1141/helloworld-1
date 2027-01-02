// Package memtune applies low-risk Go runtime memory defaults to bridge
// services.
//
// Design contract (container-memory-impl-20261216, second deployment; not part
// of the first freeze):
//   - Environment variables GOMEMLIMIT / GOGC win when they carry a valid
//     value or the explicit "off" disable, so an operator can override or
//     disable a default without rebuilding (deployment env is the
//     production authority; Apply is the bare-binary fallback). An empty,
//     zero or malformed env value is not an operator decision: Apply falls
//     back to the service default and flags InvalidEnv* so the caller can
//     log it instead of silently running uncapped (dash-broker-memory-opt
//     S2/S3).
//   - Defaults are applied once at process start via runtime/debug before the
//     service allocates its long-lived state.
//   - Each service calls Apply with its own Defaults, so a service can be
//     reverted independently by removing that call.
//
// Expected saving: Go services keep a lower heap ceiling / slightly more
// aggressive GC, typically 2-8 MiB RSS per service. Risk: a service with an
// unusual burst above its default memory limit may GC more often; override
// GOMEMLIMIT/GOGC in its env file to restore old behaviour.
package memtune

import (
	"os"
	"runtime/debug"
	"strconv"
	"strings"
)

// Indirections keep tests from mutating the test process's runtime knobs.
var (
	setMemoryLimit = debug.SetMemoryLimit
	setGCPercent   = debug.SetGCPercent
)

// Defaults is the per-service runtime memory profile. Empty MemoryLimit or
// non-positive GCPercent means "leave that knob unchanged".
type Defaults struct {
	// MemoryLimit is a Go runtime soft memory limit such as "96MiB".
	MemoryLimit string
	// GCPercent is the GOGC value (100 = Go default).
	GCPercent int
}

// Result records what Apply actually changed. MemoryLimit is -1 when the
// runtime soft limit was not set by Apply; GCPercent is 0 when not set.
type Result struct {
	MemoryLimit        int64
	GCPercent          int
	SkippedMemoryLimit bool
	SkippedGC          bool
	InvalidMemoryLimit bool
	// InvalidEnvMemoryLimit / InvalidEnvGC mark a present-but-unusable
	// GOMEMLIMIT / GOGC env value that fell back to the default.
	InvalidEnvMemoryLimit bool
	InvalidEnvGC          bool
}

// Apply sets the Go runtime memory defaults unless the corresponding
// environment variable carries a valid value or "off".
func Apply(d Defaults) Result {
	return apply(os.LookupEnv, d)
}

func apply(lookup func(string) (string, bool), d Defaults) Result {
	r := Result{MemoryLimit: -1}
	// 部署 env 是生产权威：合法值或显式 off 让位；空/0/畸形不是运维
	// 决策，回退服务默认并标 invalid_env，调用方留持久日志（S2/S3）。
	if v, ok := lookup("GOMEMLIMIT"); ok && envMemoryLimitWins(v) {
		r.SkippedMemoryLimit = true
	} else {
		if ok {
			r.InvalidEnvMemoryLimit = true
		}
		if strings.TrimSpace(d.MemoryLimit) != "" {
			if n, ok := ParseSize(d.MemoryLimit); ok {
				setMemoryLimit(n)
				r.MemoryLimit = n
			} else {
				r.InvalidMemoryLimit = true
			}
		}
	}
	if v, ok := lookup("GOGC"); ok && envGCWins(v) {
		r.SkippedGC = true
	} else {
		if ok {
			r.InvalidEnvGC = true
		}
		if d.GCPercent > 0 {
			setGCPercent(d.GCPercent)
			r.GCPercent = d.GCPercent
		}
	}
	return r
}

// envMemoryLimitWins reports whether a GOMEMLIMIT env value is an operator
// decision Apply must respect: "off" or a parseable positive size.
func envMemoryLimitWins(v string) bool {
	v = strings.TrimSpace(v)
	if strings.EqualFold(v, "off") {
		return true
	}
	_, ok := ParseSize(v)
	return ok
}

// envGCWins is the GOGC counterpart: "off" or a positive integer percent.
func envGCWins(v string) bool {
	v = strings.TrimSpace(v)
	if strings.EqualFold(v, "off") {
		return true
	}
	n, err := strconv.Atoi(v)
	return err == nil && n > 0
}

// ParseSize parses a byte size accepted by Go's GOMEMLIMIT syntax ("96MiB",
// "24576KiB", "2GiB", "1000000000", also plain KB/MB/GB). Returns false for
// empty, negative, zero or malformed input.
func ParseSize(s string) (int64, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	lower := strings.ToLower(s)
	mult := int64(1)
	switch {
	case strings.HasSuffix(lower, "gib"):
		mult, s = 1<<30, s[:len(s)-3]
	case strings.HasSuffix(lower, "mib"):
		mult, s = 1<<20, s[:len(s)-3]
	case strings.HasSuffix(lower, "kib"):
		mult, s = 1<<10, s[:len(s)-3]
	case strings.HasSuffix(lower, "gb"):
		mult, s = 1000*1000*1000, s[:len(s)-2]
	case strings.HasSuffix(lower, "mb"):
		mult, s = 1000*1000, s[:len(s)-2]
	case strings.HasSuffix(lower, "kb"):
		mult, s = 1000, s[:len(s)-2]
	case strings.HasSuffix(lower, "b"):
		s = s[:len(s)-1]
	}
	n, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
	if err != nil || n <= 0 {
		return 0, false
	}
	if n > (1<<62)/mult {
		return 0, false
	}
	return n * mult, true
}
