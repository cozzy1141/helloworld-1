package transcriptz

import (
	"bytes"
	"compress/gzip"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func fixtureLines(n int, lastKind string) []byte {
	var b bytes.Buffer
	for i := 0; i < n; i++ {
		kind := "update"
		if i == n-1 {
			kind = lastKind
		}
		fmt.Fprintf(&b, "{\"k\":%q,\"seq\":%d,\"p\":{\"text\":\"event payload %d repeated repeated repeated\"}}\n", kind, i, i)
	}
	return b.Bytes()
}

// 冻结验收 1：新 session 写 1000 行，落盘 .jsonl.zst，解压逐行一致，报体积比。
func TestAppendWriterThousandLinesRoundTrip(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sess1.jsonl.zst")
	raw := fixtureLines(1000, "turn_end")
	w, err := OpenAppendWriter(path)
	if err != nil {
		t.Fatal(err)
	}
	// 分批追加：每批一 frame，模拟活跃写入。
	lines := bytes.SplitAfter(raw, []byte("\n"))
	for i := 0; i < len(lines); i += 100 {
		end := i + 100
		if end > len(lines) {
			end = len(lines)
		}
		if err := w.Append(bytes.Join(lines[i:end], nil)); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	got, format, err := ReadAll(path)
	if err != nil {
		t.Fatal(err)
	}
	if format != FormatZstd {
		t.Fatalf("format=%v want zstd", format)
	}
	if !bytes.Equal(got, raw) {
		t.Fatalf("round trip mismatch: got %d bytes want %d", len(got), len(raw))
	}
	ratio := float64(st.Size()) / float64(len(raw))
	t.Logf("raw=%d stored=%d ratio=%.3f", len(raw), st.Size(), ratio)
	if ratio >= 0.5 {
		t.Fatalf("ratio %.3f not < 0.5", ratio)
	}
	// 经 .jsonl 基名双读同一文件。
	got2, format2, err := ReadAll(filepath.Join(dir, "sess1.jsonl"))
	if err != nil || format2 != FormatZstd || !bytes.Equal(got2, raw) {
		t.Fatalf("base-name dual read: format=%v err=%v equal=%v", format2, err, bytes.Equal(got2, raw))
	}
}

// 双读：明文、.gz 归档、BRTZ1 旧帧格式都透明。
func TestReadAllDualFormats(t *testing.T) {
	dir := t.TempDir()
	raw := fixtureLines(50, "turn_end")

	plain := filepath.Join(dir, "a.jsonl")
	if err := os.WriteFile(plain, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	got, format, err := ReadAll(plain)
	if err != nil || format != FormatPlain || !bytes.Equal(got, raw) {
		t.Fatalf("plain: format=%v err=%v equal=%v", format, err, bytes.Equal(got, raw))
	}

	gzPath := filepath.Join(dir, "b.jsonl.gz")
	f, err := os.Create(gzPath)
	if err != nil {
		t.Fatal(err)
	}
	gw := gzip.NewWriter(f)
	if _, err := gw.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	f.Close()
	got, format, err = ReadAll(filepath.Join(dir, "b.jsonl"))
	if err != nil || format != FormatGzip || !bytes.Equal(got, raw) {
		t.Fatalf("gz fallback: format=%v err=%v equal=%v", format, err, bytes.Equal(got, raw))
	}

	brtz := filepath.Join(dir, "c.jsonl.zst")
	l, err := Open(brtz)
	if err != nil {
		t.Fatal(err)
	}
	if err := l.Append(raw); err != nil {
		t.Fatal(err)
	}
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	got, format, err = ReadAll(brtz)
	if err != nil || format != FormatBRTZ || !bytes.Equal(got, raw) {
		t.Fatalf("brtz: format=%v err=%v equal=%v", format, err, bytes.Equal(got, raw))
	}

	if _, _, err := ReadAll(filepath.Join(dir, "missing.jsonl")); !os.IsNotExist(err) {
		t.Fatalf("missing err=%v want not-exist", err)
	}
}

// Resolve 偏好：活跃 .jsonl.zst > 明文 > .gz 归档。
func TestResolvePreference(t *testing.T) {
	dir := t.TempDir()
	base := filepath.Join(dir, "s.jsonl")
	if got := Resolve(base); got != "" {
		t.Fatalf("empty resolve=%q", got)
	}
	for _, suf := range []string{".gz", "", ".zst"} {
		if err := os.WriteFile(base+suf, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if got := Resolve(base); got != base+".zst" {
		t.Fatalf("resolve=%q want .zst", got)
	}
	os.Remove(base + ".zst")
	if got := Resolve(base); got != base {
		t.Fatalf("resolve=%q want plain", got)
	}
	os.Remove(base)
	if got := Resolve(base); got != base+".gz" {
		t.Fatalf("resolve=%q want .gz", got)
	}
}

func TestParseName(t *testing.T) {
	cases := []struct {
		name   string
		id     string
		format Format
		active bool
		ok     bool
	}{
		{"abc.jsonl", "abc", FormatPlain, true, true},
		{"abc.jsonl.zst", "abc", FormatZstd, true, true},
		{"abc.jsonl.gz", "abc", FormatGzip, false, true},
		{"abc.txt", "", FormatPlain, false, false},
		{".jsonl", "", FormatPlain, false, false},
	}
	for _, c := range cases {
		id, format, active, ok := ParseName(c.name)
		if id != c.id || format != c.format || active != c.active || ok != c.ok {
			t.Errorf("ParseName(%q)=(%q,%v,%v,%v) want (%q,%v,%v,%v)",
				c.name, id, format, active, ok, c.id, c.format, c.active, c.ok)
		}
	}
}

// 冻结验收 2：活跃判定压缩与明文各一份夹具，结论一致；
// bytes 增长判活不被压缩破坏（每批 frame 落盘即 size/mtime 增长）。
func TestLivenessEquivalencePlainVsZstd(t *testing.T) {
	dir := t.TempDir()
	plainPath := filepath.Join(dir, "p.jsonl")
	zstPath := filepath.Join(dir, "z.jsonl.zst")
	part1 := fixtureLines(100, "update")
	part2 := fixtureLines(10, "update")

	if err := os.WriteFile(plainPath, part1, 0o600); err != nil {
		t.Fatal(err)
	}
	w, err := OpenAppendWriter(zstPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Append(part1); err != nil {
		t.Fatal(err)
	}
	p1, err := TakeSnapshot(plainPath)
	if err != nil {
		t.Fatal(err)
	}
	z1, err := TakeSnapshot(zstPath)
	if err != nil {
		t.Fatal(err)
	}

	// 追加第二批。
	f, err := os.OpenFile(plainPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(part2); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if err := w.Append(part2); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	p2, _ := TakeSnapshot(plainPath)
	z2, _ := TakeSnapshot(zstPath)
	if !Grew(p1, p2) || !Grew(z1, z2) {
		t.Fatalf("growth: plain %d->%d grew=%v; zstd %d->%d grew=%v",
			p1.Size, p2.Size, Grew(p1, p2), z1.Size, z2.Size, Grew(z1, z2))
	}
	if Grew(p2, p2) || Grew(z2, z2) {
		t.Fatal("no-append snapshot must not report growth")
	}

	now := time.Now()
	for _, tc := range []struct {
		path string
		snap Snapshot
	}{{plainPath, p2}, {zstPath, z2}} {
		kind, ok := TailKind(tc.path)
		if !ok || kind != "update" {
			t.Fatalf("%s tail kind=%q ok=%v", tc.path, kind, ok)
		}
		if !IsLive(tc.snap, kind, now, 15*time.Minute) {
			t.Fatalf("%s should be live", tc.path)
		}
		if IsLive(tc.snap, "turn_end", now, 15*time.Minute) {
			t.Fatalf("%s turn_end must not be live", tc.path)
		}
		if IsLive(tc.snap, "usage_update", now, 15*time.Minute) {
			t.Fatalf("%s usage-only must not be live", tc.path)
		}
		if IsLive(tc.snap, kind, now.Add(time.Hour), 15*time.Minute) {
			t.Fatalf("%s stale must not be live", tc.path)
		}
	}
}

// 尾 frame 被写一半（崩溃/并发读）：容忍读返回完整 frame 前缀，尾判定可用。
func TestTornTailFrameTolerant(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "t.jsonl.zst")
	part1 := fixtureLines(100, "update")
	w, err := OpenAppendWriter(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Append(part1); err != nil {
		t.Fatal(err)
	}
	if err := w.Append(fixtureLines(100, "turn_end")); err != nil {
		t.Fatal(err)
	}
	w.Close()
	st, _ := os.Stat(path)
	if err := os.Truncate(path, st.Size()-7); err != nil {
		t.Fatal(err)
	}
	got, err := ReadAllTolerant(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(got, part1) {
		t.Fatalf("tolerant read lost complete frames: %d bytes", len(got))
	}
	if strings.Contains(string(got), "\"seq\":99,\"p\":{\"text\":\"event payload 99") &&
		bytes.Count(got, []byte("\n")) < 100 {
		t.Fatal("unexpected partial content")
	}
	kind, ok := TailKind(path)
	if !ok || kind == "" {
		t.Fatalf("tail kind after torn frame: %q ok=%v", kind, ok)
	}
}

// TailBytes 有界：只返回尾部 max 字节（解压后口径），明文/压缩一致。
func TestTailBytesBounded(t *testing.T) {
	dir := t.TempDir()
	raw := fixtureLines(500, "turn_end")
	plain := filepath.Join(dir, "p.jsonl")
	os.WriteFile(plain, raw, 0o600)
	zstPath := filepath.Join(dir, "z.jsonl.zst")
	w, err := OpenAppendWriter(zstPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Append(raw); err != nil {
		t.Fatal(err)
	}
	w.Close()
	for _, p := range []string{plain, zstPath} {
		tail, err := TailBytes(p, 256)
		if err != nil {
			t.Fatal(err)
		}
		if len(tail) != 256 || !bytes.Equal(tail, raw[len(raw)-256:]) {
			t.Fatalf("%s tail mismatch len=%d", p, len(tail))
		}
	}
}
