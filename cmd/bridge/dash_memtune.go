package main

import (
	"log"

	"github.com/stickland1101/bridge/internal/memtune"
	"github.com/stickland1101/bridge/internal/metrics"
)

// dash-broker-memory-opt ①: dash 进程内存帽。部署 compose env
// (GOMEMLIMIT/GOGC) 是生产权威，memtune.Apply 只兜底裸二进制/systemd
// 直跑；env 合法值/off 在场时 Apply 自动让位，不双重生效。只在
// cmdDash 调用，relay/serve/shim 等其它子命令不受 dash 帽波及。
// 回滚：部署 env 设 GOMEMLIMIT=off GOGC=100 重启，不需重构建。

// applyMemtune 是可注入点，单测捕获 Defaults 不真改测试进程 runtime。
var applyMemtune = memtune.Apply

func dashMemDefaults() memtune.Defaults {
	return memtune.Defaults{MemoryLimit: "96MiB", GCPercent: 50}
}

func applyDashMemtune() memtune.Result {
	r := applyMemtune(dashMemDefaults())
	snap := metrics.MemorySnapshot()
	log.Printf("dash: memtune_applied limit=%d gc=%d skipped_limit=%v skipped_gc=%v invalid_env_limit=%v invalid_env_gc=%v",
		r.MemoryLimit, r.GCPercent, r.SkippedMemoryLimit, r.SkippedGC,
		r.InvalidEnvMemoryLimit, r.InvalidEnvGC)
	log.Printf("dash: memory_snapshot gomemlimit_bytes=%d gogc_percent=%d rss_mb=%d heap_alloc_bytes=%d",
		snap.GOMEMLIMITBytes, snap.GOGCPercent, snap.RSSMB, snap.HeapAllocBytes)
	return r
}
