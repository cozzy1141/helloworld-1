package sysprobe

import (
	"os"
	"path/filepath"
	"testing"
)

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestReadCgroupAt(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "system.slice", "codeg.service")
	writeFile(t, filepath.Join(dir, "memory.current"), "1200000000\n")
	writeFile(t, filepath.Join(dir, "memory.high"), "1205862400\n")
	writeFile(t, filepath.Join(dir, "memory.max"), "1395864371\n")
	writeFile(t, filepath.Join(dir, "memory.stat"), "anon 726601728\nkernel 105484288\nfile 344965120\n")
	writeFile(t, filepath.Join(dir, "memory.events"), "low 0\nhigh 126373\nmax 12\noom 0\noom_kill 3\n")
	writeFile(t, filepath.Join(dir, "memory.pressure"), "some avg10=0.25 avg60=0.81 avg300=0.52 total=1\nfull avg10=0.24 avg60=0.79 avg300=0.49 total=1\n")

	got := ReadCgroupAt(root, "system.slice/codeg.service")
	if got.Path != "system.slice/codeg.service" {
		t.Fatalf("path=%q", got.Path)
	}
	if got.CurrentMB != 1144 { // 1200000000 / 1MiB = 1144.4
		t.Fatalf("current=%d", got.CurrentMB)
	}
	if got.HighMB != 1150 || got.MaxMB != 1331 {
		t.Fatalf("high=%d max=%d", got.HighMB, got.MaxMB)
	}
	if got.WorkingMB != 793 { // (726601728+105484288)/1MiB = 793.5
		t.Fatalf("working=%d", got.WorkingMB)
	}
	if got.HighEvents != 126373 || got.MaxEvents != 12 || got.OOMKills != 3 {
		t.Fatalf("events high=%d max=%d oom=%d", got.HighEvents, got.MaxEvents, got.OOMKills)
	}
	if got.PressureSome10 != 0.25 || got.PressureFull10 != 0.24 {
		t.Fatalf("pressure some=%v full=%v", got.PressureSome10, got.PressureFull10)
	}
	if h := got.HeadroomMB(); h != 1150-793 {
		t.Fatalf("headroom=%d", h)
	}
}

func TestCgroupHeadroomFallsBackToMax(t *testing.T) {
	c := CgroupStats{WorkingMB: 100, HighMB: 0, MaxMB: 400}
	if h := c.HeadroomMB(); h != 300 {
		t.Fatalf("headroom=%d", h)
	}
	c = CgroupStats{WorkingMB: 100}
	if h := c.HeadroomMB(); h != -1 {
		t.Fatalf("unbounded headroom=%d", h)
	}
	c = CgroupStats{WorkingMB: 500, HighMB: 400}
	if h := c.HeadroomMB(); h != 0 {
		t.Fatalf("clamped headroom=%d", h)
	}
}

func TestSelfCgroupPath(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "cgroup")
	writeFile(t, p, "0::/system.slice/codeg.service\n")
	if got := selfCgroupPath(p); got != "system.slice/codeg.service" {
		t.Fatalf("got=%q", got)
	}
	writeFile(t, p, "1:name=systemd:/x\n")
	if got := selfCgroupPath(p); got != "" {
		t.Fatalf("v1 should be empty, got=%q", got)
	}
}

func TestMemAvailable(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "meminfo")
	writeFile(t, p, "MemTotal:        1806000 kB\nMemAvailable:     717000 kB\n")
	if got := memAvailableMB(p); got != 700 { // 717000/1024 = 700.2
		t.Fatalf("got=%d", got)
	}
}
