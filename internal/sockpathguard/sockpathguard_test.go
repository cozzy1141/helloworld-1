package sockpathguard

import (
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestShortPathUnchanged(t *testing.T) {
	p := "/tmp/a.sock"
	if got := Guard(p, ""); got != p {
		t.Fatalf("Guard(%q) = %q, want unchanged", p, got)
	}
}

func TestBoundary107OK108Fallback(t *testing.T) {
	ok := "/" + strings.Repeat("a", 101) + ".sock" // 107 bytes
	if len(ok) != 107 {
		t.Fatalf("fixture len = %d, want 107", len(ok))
	}
	if got := Guard(ok, ""); got != ok {
		t.Fatalf("107-byte path changed: %q", got)
	}
	over := "/" + strings.Repeat("a", 102) + ".sock" // 108 bytes, needs NUL
	g := Guard(over, "")
	if len(g) > SunPathMax {
		t.Fatalf("guarded len = %d > %d: %q", len(g), SunPathMax, g)
	}
	if g == over {
		t.Fatalf("108-byte path not guarded: %q", g)
	}
}

func TestLongTmpdirFallbackDeterministicDistinct(t *testing.T) {
	base := "/tmp/" + strings.Repeat("deep/", 30)
	a, b := base+"one.sock", base+"two.sock"
	ga, gb := Guard(a, ""), Guard(b, "")
	if ga != Guard(a, "") {
		t.Fatalf("not deterministic: %q vs %q", ga, Guard(a, ""))
	}
	if ga == gb {
		t.Fatalf("collision: %q == %q", ga, gb)
	}
	if len(ga) > SunPathMax {
		t.Fatalf("guarded len = %d > %d", len(ga), SunPathMax)
	}
}

func TestUTF8CountedInBytes(t *testing.T) {
	p := "/" + strings.Repeat("长", 40) + ".sock" // 126 bytes, 46 runes
	if got := Guard(p, ""); len(got) > SunPathMax {
		t.Fatalf("guarded byte len = %d > %d: %q", len(got), SunPathMax, got)
	}
}

func TestLongShortBaseFallsBackToTmp(t *testing.T) {
	longBase := "/tmp/" + strings.Repeat("x", 100) // >80 bytes
	over := "/" + strings.Repeat("a", 102) + ".sock"
	g := Guard(over, longBase)
	if !strings.HasPrefix(g, "/tmp/br-") || len(g) > SunPathMax {
		t.Fatalf("long shortBase not replaced by /tmp: %q", g)
	}
}

func TestRealBindLongPathViaGuard(t *testing.T) {
	longDir, err := os.MkdirTemp("", "u3-"+strings.Repeat("x", 90)+"-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(longDir)
	want := filepath.Join(longDir, strings.Repeat("sub", 20), "s.sock")
	path := Guard(want, "")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatalf("bind guarded %q: %v", path, err)
	}
	ln.Close()
	os.Remove(path)
}

func TestNaiveLongPathReallyFails(t *testing.T) {
	// fail-first evidence: unguarded long path cannot bind
	want := "/tmp/" + strings.Repeat("y", 120) + ".sock"
	if _, err := net.Listen("unix", want); err == nil {
		t.Fatalf("unguarded long path unexpectedly bound: %q", want)
	}
}
