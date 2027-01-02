package main

import (
	"bytes"
	"log"
	"os"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/memtune"
)

// dash-broker-memory-opt red tests (S1 happy / S3 error / S4 wiring).
// then_hash=815092cf8726859039d8b031dbc7406be042818ba8c57cb3a84c92eb4919914c

func TestMemOptRedS1S4DashDefaultsAndStartupLog(t *testing.T) {
	d := dashMemDefaults()
	if d.MemoryLimit != "96MiB" || d.GCPercent != 50 {
		t.Fatalf("dashMemDefaults = %+v, want {96MiB 50}", d)
	}

	old := applyMemtune
	defer func() { applyMemtune = old }()
	var got memtune.Defaults
	applyMemtune = func(d memtune.Defaults) memtune.Result {
		got = d
		// S3 malformed env path is represented by invalid_env flags in the
		// persistent startup log line.
		return memtune.Result{
			MemoryLimit:           96 << 20,
			GCPercent:             50,
			InvalidEnvMemoryLimit: true,
			InvalidEnvGC:          true,
		}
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
	for _, want := range []string{
		"memtune_applied", "memory_snapshot", "gomemlimit_bytes=", "gogc_percent=",
		"invalid_env_limit=true", "invalid_env_gc=true",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("dash startup log missing %q: %q", want, out)
		}
	}
}

// S4 wiring: cmdDash calls memtune before flag parsing/state allocation; the
// bridge main() does not apply the dash cap to every subcommand, and the stale
// "no self-imposed cap" comment is rewritten to the deployed-env contract.
func TestMemOptRedS4DashWiringIsNotDeadCode(t *testing.T) {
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
		t.Fatalf("cmdDash must apply memtune before flag parsing: applyAt=%d flagAt=%d",
			applyAt, flagAt)
	}
	mainSrc, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	ms := string(mainSrc)
	if strings.Contains(ms, "applyDashMemtune()") || strings.Contains(ms, "memtune.Apply(") {
		t.Fatal("bridge main() must not apply dash memtune defaults to every subcommand")
	}
	if strings.Contains(ms, "不预设 GOMEMLIMIT/GOGC 自设帽") {
		t.Fatal("main.go stale no-cap comment must be rewritten to the deployed-env/defaults contract")
	}
}
