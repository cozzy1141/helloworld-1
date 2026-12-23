package archive

// BRIDGE-PUSH-FD-LEAK-20261223 回归网：
//   - 打包/清单必须响应 ctx（取消后不再压完整包，暂存 fd 才能及时关闭）；
//   - tar、manifest、大小估算/构成必须共用同一排除表；
//   - composition 能把“包为什么这么大”按顶层条目/最大文件说清楚。

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestTarGzStopsOnCanceledContext(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{"a.txt": strings.Repeat("x", 4<<20)})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var buf bytes.Buffer
	start := time.Now()
	err := TarGz(&buf, root, Options{Context: ctx})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err=%v want context.Canceled", err)
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("取消后应立即返回，实际 %s", d)
	}
}

func TestManifestStopsOnCanceledContext(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{"a.txt": strings.Repeat("x", 4<<20)})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	if _, err := BuildWorkspaceManifest(root, Options{Context: ctx}); !errors.Is(err, context.Canceled) {
		t.Fatalf("err=%v want context.Canceled", err)
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("取消后应立即返回，实际 %s", d)
	}
}

func TestTarAndManifestShareExclusions(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{
		"keep.txt":                  "k",
		"build/out.bin":             "b",
		".bridge-preserve/p.diff":   "p",
		".pi/skills/s/SKILL.md":     "s",
		"node_modules/pkg/index.js": "n",
	})

	var buf bytes.Buffer
	if err := TarGz(&buf, root, Options{}); err != nil {
		t.Fatal(err)
	}
	tarNames := tarEntryNames(t, buf.Bytes())
	m, err := BuildWorkspaceManifest(root, Options{})
	if err != nil {
		t.Fatal(err)
	}
	manNames := manifestByPath(m)

	for _, excluded := range []string{"build", ".bridge-preserve", "node_modules"} {
		if tarNames[excluded] {
			t.Errorf("tar 不应包含排除目录 %s", excluded)
		}
		for p := range manNames {
			if strings.HasPrefix(p, excluded+"/") {
				t.Errorf("manifest 不应包含排除目录下的 %s", p)
			}
		}
	}
	if !tarNames["keep.txt"] || !tarNames[".pi/skills/s/SKILL.md"] {
		t.Errorf("正常内容/项目内 skill 必须保留，tar=%v", tarNames)
	}
	if _, ok := manNames[".pi/skills/s/SKILL.md"]; !ok {
		t.Error("manifest 必须包含项目内 skill")
	}
}

func TestWorkspaceCompositionAggregatesTopLevel(t *testing.T) {
	root := t.TempDir()
	writeTree(t, root, map[string]string{
		"a/x.bin":   strings.Repeat("x", 100),
		"a/y.bin":   strings.Repeat("y", 50),
		"b/z.bin":   strings.Repeat("z", 10),
		"build/big": strings.Repeat("b", 1000),
	})
	comp, err := BuildWorkspaceComposition(root, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if comp.TotalBytes != 160 || comp.Files != 3 {
		t.Fatalf("total=%d files=%d want 160/3（build 应被排除）", comp.TotalBytes, comp.Files)
	}
	if len(comp.Top) != 2 || comp.Top[0].Path != "a" || comp.Top[0].Bytes != 150 {
		t.Fatalf("top=%+v want a=150 排第一", comp.Top)
	}
	if len(comp.Largest) == 0 || comp.Largest[0].Path != "a/x.bin" {
		t.Fatalf("largest=%+v want a/x.bin", comp.Largest)
	}
	if !strings.Contains(FormatComposition(comp), "total=160") {
		t.Fatalf("FormatComposition=%q", FormatComposition(comp))
	}
}
