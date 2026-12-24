package mountguard

import (
	"os"
	"path/filepath"
	"testing"
)

var roots = []string{"/work", "/data"}

func TestValidateOKCleans(t *testing.T) {
	got, err := Validate(Spec{Source: "/work//repo/./sub", Target: "/mnt/repo/"}, roots)
	if err != nil {
		t.Fatal(err)
	}
	if got.Source != "/work/repo/sub" || got.Target != "/mnt/repo" {
		t.Fatalf("got %+v", got)
	}
}

func TestValidateRejects(t *testing.T) {
	cases := []Spec{
		{Source: "relative/path", Target: "/mnt/x"},          // relative source
		{Source: "/work/repo", Target: "relative"},           // relative target
		{Source: "/work/../etc", Target: "/mnt/x"},           // traversal out of root
		{Source: "/etc/passwd", Target: "/mnt/x"},            // outside allowed roots
		{Source: "/work2/repo", Target: "/mnt/x"},            // prefix-sibling, not under /work
		{Source: "/work/repo", Target: "/"},                  // root target
		{Source: "/work/repo", Target: "/proc/x"},            // system target
		{Source: "/work/repo", Target: "/sys"},               // system target exact
		{Source: "/work/repo", Target: "/work/repo/inner"},   // target inside source (recursive)
		{Source: "/work/repo/sub", Target: "/work/repo"},     // source inside target (recursive)
		{Source: "/work/repo", Target: "/work/repo"},         // identical
		{Source: "", Target: "/mnt/x"},                       // empty
		{Source: "/work/re\x00po", Target: "/mnt/x"},         // NUL
		{Source: `C:\work\repo`, Target: "/mnt/x"},           // windows path on linux executor
	}
	for _, c := range cases {
		if _, err := Validate(c, roots); err == nil {
			t.Errorf("expected reject: %+v", c)
		}
	}
}

func TestValidateSymlinkEscape(t *testing.T) {
	base := t.TempDir()
	outside := t.TempDir()
	link := filepath.Join(base, "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if _, err := Validate(Spec{Source: link, Target: "/mnt/x"}, []string{base}); err == nil {
		t.Fatal("symlink escaping allowed root must reject")
	}
	// Symlink staying inside the root is fine and resolves.
	real := filepath.Join(base, "real")
	if err := os.Mkdir(real, 0o755); err != nil {
		t.Fatal(err)
	}
	inner := filepath.Join(base, "inner")
	if err := os.Symlink(real, inner); err != nil {
		t.Fatal(err)
	}
	got, err := Validate(Spec{Source: inner, Target: "/mnt/x"}, []string{base})
	if err != nil {
		t.Fatal(err)
	}
	if got.Source != real {
		t.Fatalf("resolved source = %q want %q", got.Source, real)
	}
}

func TestValidateNoRootsMeansAnyAbsSource(t *testing.T) {
	if _, err := Validate(Spec{Source: "/anywhere/x", Target: "/mnt/x"}, nil); err != nil {
		t.Fatal(err)
	}
}

func TestDecideIdempotent(t *testing.T) {
	spec := Spec{Source: "/work/repo", Target: "/mnt/repo", ReadOnly: true}
	cases := []struct {
		existing []Spec
		want     Action
	}{
		{nil, ActionMount},
		{[]Spec{spec}, ActionNoop}, // identical re-mount
		{[]Spec{{Source: "/work//repo/", Target: "/mnt/repo/", ReadOnly: true}}, ActionNoop}, // cleaned-equal
		{[]Spec{{Source: "/work/other", Target: "/mnt/repo", ReadOnly: true}}, ActionConflict},
		{[]Spec{{Source: "/work/repo", Target: "/mnt/repo", ReadOnly: false}}, ActionConflict}, // ro flip
		{[]Spec{{Source: "/data/x", Target: "/mnt/other"}}, ActionMount},
	}
	for i, c := range cases {
		got, err := Decide(spec, c.existing)
		if err != nil {
			t.Fatalf("case %d: %v", i, err)
		}
		if got != c.want {
			t.Errorf("case %d: got %v want %v", i, got, c.want)
		}
	}
}

func TestDecideValidatesFirst(t *testing.T) {
	if _, err := Decide(Spec{Source: "../x", Target: "/mnt/x"}, nil); err == nil {
		t.Fatal("invalid spec must error, not mount")
	}
}
