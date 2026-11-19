package archive

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"os"
	"path/filepath"
	"testing"
)

func makeTar(t *testing.T, entries map[string]string) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, body := range entries {
		if err := tw.WriteHeader(&tar.Header{
			Typeflag: tar.TypeReg,
			Name:     name,
			Mode:     0o644,
			Size:     int64(len(body)),
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	tw.Close()
	gz.Close()
	return &buf
}

func TestExtractRejectsTraversal(t *testing.T) {
	bad := []string{
		"../escape.txt",
		"a/../../escape.txt",
		"/etc/passwd",
	}
	for _, name := range bad {
		dest := t.TempDir()
		buf := makeTar(t, map[string]string{name: "pwned"})
		if _, err := ExtractTarGz(buf, dest); err == nil {
			t.Fatalf("路径 %q 应被拒绝", name)
		}
	}
}

func TestExtractHappyPath(t *testing.T) {
	dest := t.TempDir()
	buf := makeTar(t, map[string]string{
		"a.txt":     "hello",
		"sub/b.txt": "world",
	})
	n, err := ExtractTarGz(buf, dest)
	if err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Fatalf("期望 2 个文件, got %d", n)
	}
	b, err := os.ReadFile(filepath.Join(dest, "sub", "b.txt"))
	if err != nil || string(b) != "world" {
		t.Fatalf("内容不符: %q %v", b, err)
	}
}

func TestRoundTripSkipsHeavyDirs(t *testing.T) {
	src := t.TempDir()
	os.WriteFile(filepath.Join(src, "keep.txt"), []byte("keep"), 0o644)
	os.MkdirAll(filepath.Join(src, "node_modules", "x"), 0o755)
	os.WriteFile(filepath.Join(src, "node_modules", "x", "big.js"), []byte("junk"), 0o644)

	var buf bytes.Buffer
	if err := TarGz(&buf, src, Options{}); err != nil {
		t.Fatal(err)
	}
	dest := t.TempDir()
	n, err := ExtractTarGz(&buf, dest)
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("应只打包 1 个文件, got %d", n)
	}
	if _, err := os.Stat(filepath.Join(dest, "node_modules")); err == nil {
		t.Fatal("node_modules 不应被传输")
	}
}
