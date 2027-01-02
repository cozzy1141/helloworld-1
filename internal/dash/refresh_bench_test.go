package dash

import (
	"fmt"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/stickland1101/bridge/internal/proto"
)

// dash-broker-memory-opt ④ 性能类证据：Snapshot 深拷贝 / stateSignature
// / stateResponse 心跳的 alloc 量级。fixture 为合成样本（50 后端 ×
// 90 历史点 × 12 进程），生产量级 UNKNOWN，数字不可外推生产占比；
// 增量改造判据（alloc 占比 >20%）须生产 /metrics 采样相位对齐后另判，
// 本路只 bench + 记录，不做增量实现。
//
// 跑法：go test ./internal/dash/ -bench 'Snapshot|Signature|Heartbeat' -benchmem

func benchCollector(b testing.TB) *Collector {
	b.Helper()
	backends := make([]Backend, 50)
	for i := range backends {
		hist := make([]Sample, 90)
		for j := range hist {
			hist[j] = Sample{TS: int64(j), MemUsed: 42.5, SwapUsed: 128, Load1: 1.5, Procs: 300}
		}
		backends[i] = Backend{
			Name: fmt.Sprintf("backend-%02d", i), URL: "http://127.0.0.1:9000",
			OK: true, History: hist, Procs: make([]proto.Proc, 12), ProcsTotal: 300,
		}
	}
	return &Collector{
		cfg:  Config{BridgeDBPath: filepath.Join(b.TempDir(), "missing.db")},
		snap: Snapshot{TS: 1, Rev: 7, Backends: backends},
		rev:  7,
	}
}

func BenchmarkSnapshotDeepCopy(b *testing.B) {
	c := benchCollector(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = c.Snapshot()
	}
}

func BenchmarkStateSignature(b *testing.B) {
	c := benchCollector(b)
	snap := c.snap
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = stateSignature(snap)
	}
}

func BenchmarkStateResponseHeartbeat(b *testing.B) {
	c := benchCollector(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_, full := c.stateResponse(7, false, Viewer{})
		if full {
			b.Fatal("heartbeat path must not return full snapshot")
		}
	}
}

// 性能类机器证据（CI 内可读日志）：三条路径 bytes/op 量级。
// 断言只钉不变量（心跳不回全量、三者 alloc >0），占比判据不在此判。
func TestMemoryOptAllocEvidence(t *testing.T) {
	c := benchCollector(t)
	measure := func(name string, fn func()) float64 {
		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		const n = 200
		for i := 0; i < n; i++ {
			fn()
		}
		runtime.ReadMemStats(&after)
		per := float64(after.TotalAlloc-before.TotalAlloc) / n
		t.Logf("memory-opt alloc %s bytes/op=%.0f (fixture=50 backends x90 history x12 procs, synthetic)", name, per)
		if per <= 0 {
			t.Fatalf("%s alloc bytes/op = %.0f, want >0 measurement", name, per)
		}
		return per
	}
	snapB := measure("SnapshotDeepCopy", func() { _ = c.Snapshot() })
	sigB := measure("StateSignature", func() { _ = stateSignature(c.snap) })
	hbB := measure("StateResponseHeartbeat", func() {
		if _, full := c.stateResponse(7, false, Viewer{}); full {
			t.Fatal("heartbeat returned full")
		}
	})
	t.Logf("memory-opt alloc summary snapshot=%.0f signature=%.0f heartbeat=%.0f bytes/op; "+
		"incremental criterion (>20%% of production alloc) NOT established by synthetic fixture, "+
		"needs production /metrics sampling; no incremental implementation in this row", snapB, sigB, hbB)
}
