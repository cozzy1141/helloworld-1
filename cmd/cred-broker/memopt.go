package main

import (
	"log"

	"github.com/stickland1101/bridge/internal/credbroker"
	"github.com/stickland1101/bridge/internal/memtune"
	"github.com/stickland1101/bridge/internal/metrics"
)

// dash-broker-memory-opt ①②: broker 进程内存帽 + caps prune 入口。
// 部署 compose env (GOMEMLIMIT/GOGC) 是生产权威，memtune.Apply 只
// 兜底裸二进制；env 合法值/off 在场时自动让位。回滚：env 设
// GOMEMLIMIT=off GOGC=100 重启，不需重构建。

// applyMemtune 是可注入点，单测捕获 Defaults 不真改测试进程 runtime。
var applyMemtune = memtune.Apply

func brokerMemDefaults() memtune.Defaults {
	return memtune.Defaults{MemoryLimit: "64MiB", GCPercent: 50}
}

func applyBrokerMemtune() memtune.Result {
	r := applyMemtune(brokerMemDefaults())
	snap := metrics.MemorySnapshot()
	log.Printf("cred-broker: memtune_applied limit=%d gc=%d skipped_limit=%v skipped_gc=%v invalid_env_limit=%v invalid_env_gc=%v",
		r.MemoryLimit, r.GCPercent, r.SkippedMemoryLimit, r.SkippedGC,
		r.InvalidEnvMemoryLimit, r.InvalidEnvGC)
	log.Printf("cred-broker: memory_snapshot gomemlimit_bytes=%d gogc_percent=%d rss_mb=%d heap_alloc_bytes=%d",
		snap.GOMEMLIMITBytes, snap.GOGCPercent, snap.RSSMB, snap.HeapAllocBytes)
	return r
}

// syncThenPruneCaps 先把 capabilities.json 全量推入 cred_capabilities
// 审计投影，再 prune 过宽限期的过期/吊销记录（顺序硬约束：反过来会
// 让从未 sync 的存量记录在投影里永久缺行）。sync 失败只记日志继续：
// Prune 删前逐条 notify sink，写失败的记录不删，审计零缺口。
func syncThenPruneCaps(store *credbroker.Store) (int, error) {
	if err := store.SyncCapabilities(); err != nil {
		log.Printf("cred-broker: capability unified-db sync deferred to spool: %v", err)
	}
	n, err := store.Prune()
	total, prunedTotal := store.CapsStats()
	log.Printf("cred-broker: caps_pruned=%d caps_total=%d caps_pruned_total=%d grace=%s",
		n, total, prunedTotal, credbroker.CapPruneGrace)
	return n, err
}
