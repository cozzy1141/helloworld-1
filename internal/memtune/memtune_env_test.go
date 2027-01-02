package memtune

import "testing"

// dash-broker-memory-opt S2 boundary / S3 error (then_hash
// 8b6b8d325bf496b181d609be4c43416b2ca9ca84964fca640813dbc60e9cc865):
// env 优先只认合法值与显式 off；未设走默认，空/0/畸形回退默认且不崩，
// 并在 Result 里明示 invalid_env，调用方据此留持久日志。

func stubRuntime(t *testing.T) (limit *int64, gc *int) {
	t.Helper()
	oldLimit, oldGC := setMemoryLimit, setGCPercent
	t.Cleanup(func() { setMemoryLimit, setGCPercent = oldLimit, oldGC })
	var l int64
	var g int
	setMemoryLimit = func(n int64) int64 { l = n; return 0 }
	setGCPercent = func(n int) int { g = n; return 0 }
	return &l, &g
}

func TestApplyMalformedEnvFallsBackToDefault(t *testing.T) {
	limit, gc := stubRuntime(t)
	for _, tc := range []struct{ name, mem, gogc string }{
		{"empty", "", ""},
		{"blank", "  ", " "},
		{"zero", "0", "0"},
		{"garbage", "banana", "banana"},
		{"negative", "-64MiB", "-5"},
		{"bad-unit", "64XiB", "50.5"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			*limit, *gc = 0, 0
			env := map[string]string{"GOMEMLIMIT": tc.mem, "GOGC": tc.gogc}
			r := apply(func(k string) (string, bool) { v, ok := env[k]; return v, ok },
				Defaults{MemoryLimit: "96MiB", GCPercent: 50})
			if r.SkippedMemoryLimit || r.SkippedGC {
				t.Fatalf("malformed env must not skip defaults: %+v", r)
			}
			if !r.InvalidEnvMemoryLimit || !r.InvalidEnvGC {
				t.Fatalf("malformed env must be flagged invalid_env: %+v", r)
			}
			if r.MemoryLimit != 96<<20 || r.GCPercent != 50 || *limit != 96<<20 || *gc != 50 {
				t.Fatalf("fallback defaults not applied: %+v runtime limit=%d gc=%d", r, *limit, *gc)
			}
		})
	}
}

func TestApplyOffEnvSkipsDefaults(t *testing.T) {
	limit, gc := stubRuntime(t)
	for _, v := range []string{"off", "OFF", " off "} {
		env := map[string]string{"GOMEMLIMIT": v, "GOGC": v}
		r := apply(func(k string) (string, bool) { s, ok := env[k]; return s, ok },
			Defaults{MemoryLimit: "96MiB", GCPercent: 50})
		if !r.SkippedMemoryLimit || !r.SkippedGC || r.InvalidEnvMemoryLimit || r.InvalidEnvGC {
			t.Fatalf("off env must skip cleanly (%q): %+v", v, r)
		}
	}
	if *limit != 0 || *gc != 0 {
		t.Fatalf("off env touched runtime: limit=%d gc=%d", *limit, *gc)
	}
}

func TestApplyValidEnvWinsPerKnob(t *testing.T) {
	limit, gc := stubRuntime(t)
	// GOMEMLIMIT 合法 env 赢、GOGC 畸形回退：两旋钮独立判定。
	env := map[string]string{"GOMEMLIMIT": "128MiB", "GOGC": "junk"}
	r := apply(func(k string) (string, bool) { v, ok := env[k]; return v, ok },
		Defaults{MemoryLimit: "96MiB", GCPercent: 50})
	if !r.SkippedMemoryLimit || r.InvalidEnvMemoryLimit || *limit != 0 {
		t.Fatalf("valid GOMEMLIMIT env must win: %+v limit=%d", r, *limit)
	}
	if r.SkippedGC || !r.InvalidEnvGC || r.GCPercent != 50 || *gc != 50 {
		t.Fatalf("malformed GOGC must fall back: %+v gc=%d", r, *gc)
	}
	// 反向：GOMEMLIMIT 畸形回退、GOGC 合法 env 赢。
	*limit, *gc = 0, 0
	env = map[string]string{"GOMEMLIMIT": "junk", "GOGC": "100"}
	r = apply(func(k string) (string, bool) { v, ok := env[k]; return v, ok },
		Defaults{MemoryLimit: "64MiB", GCPercent: 50})
	if r.SkippedMemoryLimit || !r.InvalidEnvMemoryLimit || r.MemoryLimit != 64<<20 || *limit != 64<<20 {
		t.Fatalf("malformed GOMEMLIMIT must fall back: %+v limit=%d", r, *limit)
	}
	if !r.SkippedGC || r.InvalidEnvGC || *gc != 0 {
		t.Fatalf("valid GOGC env must win: %+v gc=%d", r, *gc)
	}
}

func TestApplyUnsetEnvUsesDefaults(t *testing.T) {
	limit, gc := stubRuntime(t)
	r := apply(func(string) (string, bool) { return "", false },
		Defaults{MemoryLimit: "64MiB", GCPercent: 50})
	if r.SkippedMemoryLimit || r.SkippedGC || r.InvalidEnvMemoryLimit || r.InvalidEnvGC {
		t.Fatalf("unset env must apply defaults cleanly: %+v", r)
	}
	if r.MemoryLimit != 64<<20 || r.GCPercent != 50 || *limit != 64<<20 || *gc != 50 {
		t.Fatalf("defaults not applied: %+v limit=%d gc=%d", r, *limit, *gc)
	}
}
