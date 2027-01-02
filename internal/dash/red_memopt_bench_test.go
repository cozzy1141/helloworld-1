package dash

import (
	"fmt"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/stickland1101/bridge/internal/proto"
)

// dash-broker-memory-opt red tests (④ perf evidence gate).
// then_hash=815092cf8726859039d8b031dbc7406be042818ba8c57cb3a84c92eb4919914c
//
// ④ stays evidence-gated: Snapshot deep-copy/state signature allocations are
// measured with benchmem; incremental snapshot implementation is only allowed
// after production pprof proves its share >20%. This red suite freezes the
// measurement surface and heartbeat invariant without doing incremental work.
//
// Run: go test ./internal/dash -bench 'MemOptRed' -benchmem

func redMemOptBenchCollector(b testing.TB) *Collector {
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

func BenchmarkMemOptRedSnapshotDeepCopy(b *testing.B) {
	c := redMemOptBenchCollector(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = c.Snapshot()
	}
}

func BenchmarkMemOptRedStateSignature(b *testing.B) {
	c := redMemOptBenchCollector(b)
	snap := c.snap
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = stateSignature(snap)
	}
}

func BenchmarkMemOptRedStateResponseHeartbeat(b *testing.B) {
	c := redMemOptBenchCollector(b)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_, full := c.stateResponse(7, false, Viewer{})
		if full {
			b.Fatal("heartbeat path must not return full snapshot")
		}
	}
}

// S4 perf: all three paths return measurable allocations (>0) and heartbeat
// never degrades to a full snapshot; percentages are not extrapolated from
// this synthetic fixture (production pprof evidence still required for ④).
func TestMemOptRedS4PerfAllocEvidenceAndHeartbeatInvariant(t *testing.T) {
	c := redMemOptBenchCollector(t)
	measure := func(name string, fn func()) float64 {
		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		const iterations = 200
		for i := 0; i < iterations; i++ {
			fn()
		}
		runtime.ReadMemStats(&after)
		per := float64(after.TotalAlloc-before.TotalAlloc) / iterations
		t.Logf("memory-opt red alloc %s bytes/op=%.0f (synthetic fixture; production share UNKNOWN)", name, per)
		if per <= 0 {
			t.Fatalf("%s alloc bytes/op = %.0f, want >0 measurement", name, per)
		}
		return per
	}
	measure("SnapshotDeepCopy", func() { _ = c.Snapshot() })
	measure("StateSignature", func() { _ = stateSignature(c.snap) })
	measure("StateResponseHeartbeat", func() {
		if _, full := c.stateResponse(7, false, Viewer{}); full {
			t.Fatal("heartbeat returned full snapshot")
		}
	})
}
