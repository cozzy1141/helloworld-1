package memtune

import "testing"

// dash-broker-memory-opt red tests (S2 boundary / S3 error / S4 property).
// then_hash=815092cf8726859039d8b031dbc7406be042818ba8c57cb3a84c92eb4919914c
//
// Frozen contract for this row:
//   - unset env uses the service Defaults (not unlimited);
//   - a present-but-empty/zero/malformed env is NOT an operator decision:
//     it falls back to the service Defaults, flags InvalidEnv*, and never panics
//     so the startup wiring can leave a persistent memtune_applied log;
//   - a valid env value or explicit "off" wins per knob and skips that default.

func redMemOptStubRuntime(t *testing.T) (limit *int64, gc *int) {
	t.Helper()
	oldLimit, oldGC := setMemoryLimit, setGCPercent
	t.Cleanup(func() { setMemoryLimit, setGCPercent = oldLimit, oldGC })
	var l int64
	var g int
	setMemoryLimit = func(n int64) int64 { l = n; return 0 }
	setGCPercent = func(n int) int { g = n; return 0 }
	return &l, &g
}

// S2 boundary: unset / 0 / malformed GOMEMLIMIT and GOGC all resolve
// deterministically to service defaults without crashing.
func TestMemOptRedS2UnsetZeroMalformedEnv(t *testing.T) {
	limit, gc := redMemOptStubRuntime(t)
	cases := []struct {
		name      string
		mem       string
		memSet    bool
		gogc      string
		gogcSet   bool
		wantLimit int64
		wantGC    int
		invalid   bool
	}{
		{"unset", "", false, "", false, 96 << 20, 50, false},
		{"empty", "", true, "", true, 96 << 20, 50, true},
		{"blank", "  ", true, " ", true, 96 << 20, 50, true},
		{"zero", "0", true, "0", true, 96 << 20, 50, true},
		{"garbage", "banana", true, "banana", true, 96 << 20, 50, true},
		{"negative", "-64MiB", true, "-5", true, 96 << 20, 50, true},
		{"bad-unit", "64XiB", true, "50.5", true, 96 << 20, 50, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			*limit, *gc = 0, 0
			r := apply(func(k string) (string, bool) {
				switch k {
				case "GOMEMLIMIT":
					return tc.mem, tc.memSet
				case "GOGC":
					return tc.gogc, tc.gogcSet
				}
				return "", false
			}, Defaults{MemoryLimit: "96MiB", GCPercent: 50})
			if r.SkippedMemoryLimit || r.SkippedGC {
				t.Fatalf("%s: env must not skip defaults: %+v", tc.name, r)
			}
			if r.InvalidEnvMemoryLimit != tc.invalid || r.InvalidEnvGC != tc.invalid {
				t.Fatalf("%s: invalid env flags = (%v,%v), want %v: %+v",
					tc.name, r.InvalidEnvMemoryLimit, r.InvalidEnvGC, tc.invalid, r)
			}
			if r.MemoryLimit != tc.wantLimit || r.GCPercent != tc.wantGC {
				t.Fatalf("%s: result = %+v, want limit=%d gc=%d",
					tc.name, r, tc.wantLimit, tc.wantGC)
			}
			if *limit != tc.wantLimit || *gc != tc.wantGC {
				t.Fatalf("%s: runtime = limit=%d gc=%d, want %d/%d",
					tc.name, *limit, *gc, tc.wantLimit, tc.wantGC)
			}
		})
	}
}

// S2 boundary / S3 error: valid env values and explicit off are operator
// decisions; each knob is independent and one bad knob never discards the other.
func TestMemOptRedS2OffAndValidEnvWinsPerKnob(t *testing.T) {
	limit, gc := redMemOptStubRuntime(t)
	for _, v := range []string{"off", "OFF", " off "} {
		*limit, *gc = 0, 0
		env := map[string]string{"GOMEMLIMIT": v, "GOGC": v}
		r := apply(func(k string) (string, bool) { x, ok := env[k]; return x, ok },
			Defaults{MemoryLimit: "96MiB", GCPercent: 50})
		if !r.SkippedMemoryLimit || !r.SkippedGC ||
			r.InvalidEnvMemoryLimit || r.InvalidEnvGC {
			t.Fatalf("off env %q must skip cleanly: %+v", v, r)
		}
		if *limit != 0 || *gc != 0 {
			t.Fatalf("off env %q touched runtime: limit=%d gc=%d", v, *limit, *gc)
		}
	}

	*limit, *gc = 0, 0
	env := map[string]string{"GOMEMLIMIT": "128MiB", "GOGC": "junk"}
	r := apply(func(k string) (string, bool) { x, ok := env[k]; return x, ok },
		Defaults{MemoryLimit: "96MiB", GCPercent: 50})
	if !r.SkippedMemoryLimit || r.InvalidEnvMemoryLimit || *limit != 0 {
		t.Fatalf("valid GOMEMLIMIT env must win: %+v limit=%d", r, *limit)
	}
	if r.SkippedGC || !r.InvalidEnvGC || r.GCPercent != 50 || *gc != 50 {
		t.Fatalf("malformed GOGC must fall back to default: %+v gc=%d", r, *gc)
	}

	*limit, *gc = 0, 0
	env = map[string]string{"GOMEMLIMIT": "junk", "GOGC": "100"}
	r = apply(func(k string) (string, bool) { x, ok := env[k]; return x, ok },
		Defaults{MemoryLimit: "64MiB", GCPercent: 50})
	if r.SkippedMemoryLimit || !r.InvalidEnvMemoryLimit || r.MemoryLimit != 64<<20 || *limit != 64<<20 {
		t.Fatalf("malformed GOMEMLIMIT must fall back to default: %+v limit=%d", r, *limit)
	}
	if !r.SkippedGC || r.InvalidEnvGC || *gc != 0 {
		t.Fatalf("valid GOGC env must win: %+v gc=%d", r, *gc)
	}
}

// S2/S3 property-style sweep: any combination of unset/valid/off/malformed
// inputs is deterministic, panic-free, and never leaves a malformed env as
// "defaults skipped" (which would silently run uncapped).
func TestMemOptRedS2S3EnvResolutionProperty(t *testing.T) {
	limit, gc := redMemOptStubRuntime(t)
	tokens := []string{"", " ", "0", "banana", "off", "OFF", "64MiB", "128MiB", "50", "100", "-1", "50.5"}
	lookupFor := func(mem, gogc string) func(string) (string, bool) {
		return func(k string) (string, bool) {
			switch k {
			case "GOMEMLIMIT":
				return mem, true
			case "GOGC":
				return gogc, true
			}
			return "", false
		}
	}
	for _, mem := range tokens {
		for _, gogc := range tokens {
			*limit, *gc = 0, 0
			r := apply(lookupFor(mem, gogc), Defaults{MemoryLimit: "96MiB", GCPercent: 50})
			memValid := mem == "off" || mem == "OFF" || func() bool {
				_, ok := ParseSize(mem)
				return ok
			}()
			if memValid {
				if !r.SkippedMemoryLimit || r.InvalidEnvMemoryLimit || *limit != 0 {
					t.Fatalf("mem=%q gogc=%q: valid mem env must win: %+v", mem, gogc, r)
				}
			} else {
				if r.SkippedMemoryLimit || !r.InvalidEnvMemoryLimit ||
					r.MemoryLimit != 96<<20 || *limit != 96<<20 {
					t.Fatalf("mem=%q gogc=%q: malformed mem env must fall back: %+v", mem, gogc, r)
				}
			}
			gcValid := gogc == "off" || gogc == "OFF" || gogc == "50" || gogc == "100"
			if gcValid {
				if !r.SkippedGC || r.InvalidEnvGC || *gc != 0 {
					t.Fatalf("mem=%q gogc=%q: valid gc env must win: %+v", mem, gogc, r)
				}
			} else {
				if r.SkippedGC || !r.InvalidEnvGC || r.GCPercent != 50 || *gc != 50 {
					t.Fatalf("mem=%q gogc=%q: malformed gc env must fall back: %+v", mem, gogc, r)
				}
			}
		}
	}
}

func TestMemOptRedS2ParseSizeContract(t *testing.T) {
	for _, s := range []string{"", " ", "0", "-1", "banana", "64XiB", "1.5MiB"} {
		if n, ok := ParseSize(s); ok || n != 0 {
			t.Fatalf("ParseSize(%q) = (%d,%v), want (0,false)", s, n, ok)
		}
	}
	for _, tc := range []struct {
		in   string
		want int64
	}{
		{"96MiB", 96 << 20},
		{"64MiB", 64 << 20},
		{"1GiB", 1 << 30},
		{"1024KiB", 1024 << 10},
		{"100MB", 100 * 1000 * 1000},
	} {
		if got, ok := ParseSize(tc.in); !ok || got != tc.want {
			t.Fatalf("ParseSize(%q) = (%d,%v), want (%d,true)", tc.in, got, ok, tc.want)
		}
	}
}
