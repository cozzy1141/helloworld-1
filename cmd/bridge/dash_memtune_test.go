package main

import (
	"bytes"
	"log"
	"os"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/memtune"
)

// dash-broker-memory-opt ① S1/S4: dash 子命令入口真调用 memtune，
// 默认 96MiB/GOGC=50，持久日志埋 memtune_applied + memory_snapshot
// 真行字面（部署后探针面），且只挂 cmdDash 不波及其它子命令。

func TestDashMemDefaults(t *testing.T) {
	d := dashMemDefaults()
	if d.MemoryLimit != "96MiB" || d.GCPercent != 50 {
		t.Fatalf("dashMemDefaults = %+v, want {96MiB 50}", d)
	}
}

func TestApplyDashMemtuneWiringAndLog(t *testing.T) {
	old := applyMemtune
	defer func() { applyMemtune = old }()
	var got memtune.Defaults
	applyMemtune = func(d memtune.Defaults) memtune.Result {
		got = d
		return memtune.Result{MemoryLimit: 96 << 20, GCPercent: 50}
	}
	var buf bytes.Buffer
	oldOut := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(oldOut)

	r := applyDashMemtune()
	if got.MemoryLimit != "96MiB" || got.GCPercent != 50 {
		t.Fatalf("applyDashMemtune passed %+v, want {96MiB 50}", got)
	}
	if r.MemoryLimit != 96<<20 || r.GCPercent != 50 {
		t.Fatalf("applyDashMemtune result = %+v", r)
	}
	out := buf.String()
	for _, want := range []string{"memtune_applied", "memory_snapshot", "gomemlimit_bytes=", "gogc_percent="} {
		if !strings.Contains(out, want) {
			t.Fatalf("dash startup log missing %q: %q", want, out)
		}
	}
}

// S4 wiring 静态面：cmdDash 在 flag 解析前调用 applyDashMemtune，
// bridge main() 不调用（relay/serve/shim 不被 dash 帽波及）。
func TestDashMemtuneOnlyInCmdDash(t *testing.T) {
	dashSrc, err := os.ReadFile("dash.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(dashSrc)
	i := strings.Index(s, "func cmdDash(")
	if i < 0 {
		t.Fatal("cmdDash not found in dash.go")
	}
	body := s[i:]
	applyAt := strings.Index(body, "applyDashMemtune()")
	flagAt := strings.Index(body, "flag.NewFlagSet")
	if applyAt < 0 || flagAt < 0 || applyAt > flagAt {
		t.Fatalf("cmdDash must apply memtune before flag parsing: applyAt=%d flagAt=%d", applyAt, flagAt)
	}
	mainSrc, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(mainSrc), "applyDashMemtune()") ||
		strings.Contains(string(mainSrc), "memtune.Apply(") {
		t.Fatal("bridge main() must not apply dash memtune defaults to every subcommand")
	}
	if strings.Contains(string(mainSrc), "不预设 GOMEMLIMIT/GOGC 自设帽") {
		t.Fatal("main.go stale no-cap comment must be rewritten to the deployed-env/defaults contract")
	}
}
