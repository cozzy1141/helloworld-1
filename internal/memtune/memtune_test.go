package memtune

import "testing"

func TestParseSize(t *testing.T) {
	cases := []struct {
		in   string
		want int64
		ok   bool
	}{
		{"64MiB", 64 << 20, true},
		{" 96mib ", 96 << 20, true},
		{"24576KiB", 24576 << 10, true},
		{"2GiB", 2 << 30, true},
		{"1000000000", 1000000000, true},
		{"500MB", 500 * 1000 * 1000, true},
		{"8kb", 8000, true},
		{"12B", 12, true},
		{"", 0, false},
		{"0", 0, false},
		{"-1MiB", 0, false},
		{"abc", 0, false},
		{"10XiB", 0, false},
	}
	for _, tc := range cases {
		got, ok := ParseSize(tc.in)
		if ok != tc.ok || (ok && got != tc.want) {
			t.Fatalf("ParseSize(%q) = (%d,%v), want (%d,%v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

func TestApplyEnvOverrideWins(t *testing.T) {
	oldLimit, oldGC := setMemoryLimit, setGCPercent
	defer func() { setMemoryLimit, setGCPercent = oldLimit, oldGC }()

	var limitSet int64
	var gcSet int
	setMemoryLimit = func(n int64) int64 { limitSet = n; return 0 }
	setGCPercent = func(n int) int { gcSet = n; return 0 }

	env := map[string]string{"GOMEMLIMIT": "48MiB", "GOGC": "50"}
	r := apply(func(k string) (string, bool) {
		v, ok := env[k]
		return v, ok
	}, Defaults{MemoryLimit: "96MiB", GCPercent: 75})
	if r.MemoryLimit != -1 || r.GCPercent != 0 || !r.SkippedMemoryLimit || !r.SkippedGC {
		t.Fatalf("env override not respected: %+v", r)
	}
	if limitSet != 0 || gcSet != 0 {
		t.Fatalf("runtime modified despite env: limit=%d gc=%d", limitSet, gcSet)
	}
}

// dash-broker-memory-opt S2/S3 改口径：空 env 不再算运维显式设置，
// 回退默认并标 invalid_env（显式关闭改用 off，见 memtune_env_test.go）。
func TestApplyEmptyEnvFallsBackToDefault(t *testing.T) {
	oldLimit, oldGC := setMemoryLimit, setGCPercent
	defer func() { setMemoryLimit, setGCPercent = oldLimit, oldGC }()
	var limitSet int64
	var gcSet int
	setMemoryLimit = func(n int64) int64 { limitSet = n; return 0 }
	setGCPercent = func(n int) int { gcSet = n; return 0 }
	env := map[string]string{"GOMEMLIMIT": "", "GOGC": " "}
	r := apply(func(k string) (string, bool) {
		v, ok := env[k]
		return v, ok
	}, Defaults{MemoryLimit: "96MiB", GCPercent: 75})
	if r.SkippedMemoryLimit || r.SkippedGC || !r.InvalidEnvMemoryLimit || !r.InvalidEnvGC {
		t.Fatalf("present-but-empty env must fall back to defaults: %+v", r)
	}
	if limitSet != 96<<20 || gcSet != 75 {
		t.Fatalf("fallback defaults not applied: limit=%d gc=%d", limitSet, gcSet)
	}
}

func TestApplyDefaults(t *testing.T) {
	oldLimit, oldGC := setMemoryLimit, setGCPercent
	defer func() { setMemoryLimit, setGCPercent = oldLimit, oldGC }()

	var limitSet int64
	var gcSet int
	setMemoryLimit = func(n int64) int64 { limitSet = n; return 0 }
	setGCPercent = func(n int) int { gcSet = n; return 0 }

	r := apply(func(string) (string, bool) { return "", false }, Defaults{MemoryLimit: "96MiB", GCPercent: 75})
	if r.MemoryLimit != 96<<20 || r.GCPercent != 75 {
		t.Fatalf("result = %+v", r)
	}
	if limitSet != 96<<20 || gcSet != 75 {
		t.Fatalf("runtime got limit=%d gc=%d", limitSet, gcSet)
	}
}

func TestApplyInvalidDefaultLeavesRuntime(t *testing.T) {
	oldLimit, oldGC := setMemoryLimit, setGCPercent
	defer func() { setMemoryLimit, setGCPercent = oldLimit, oldGC }()

	called := false
	setMemoryLimit = func(n int64) int64 { called = true; return 0 }
	setGCPercent = func(n int) int { called = true; return 0 }

	r := apply(func(string) (string, bool) { return "", false }, Defaults{MemoryLimit: "nope", GCPercent: 0})
	if !r.InvalidMemoryLimit || called || r.MemoryLimit != -1 {
		t.Fatalf("invalid default should be ignored: %+v called=%v", r, called)
	}
}
