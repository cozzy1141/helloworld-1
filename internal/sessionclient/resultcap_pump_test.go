package sessionclient

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"

	"github.com/stickland1101/bridge/internal/server"
)

// 端到端冒烟：真实 pump + 执行端 server 跑 cat，大工具结果必须在执行端
// wire 侧（入环/上隧道前）被截断、全文落执行端 artifact，控制面认
// [bridge-truncated 标记不重复截；连续 usage_update 必须降频；其余行不丢。
func TestPumpCapsToolResultEndToEnd(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("BRIDGE_SESSION_TMP", tmp)
	t.Setenv("BRIDGE_ACP_TOOL_RESULT_MAX_BYTES", "4096")
	wireArtifacts := filepath.Join(tmp, "wire-artifacts")
	t.Setenv("BRIDGE_WIRE_TOOL_ARTIFACT_DIR", wireArtifacts)

	h := newHarness(t, server.Config{})
	in := NewInput(8 << 20)
	var script strings.Builder
	big := strings.Repeat("B", 200<<10)
	script.WriteString(toolResultLine("tc-e2e", big))
	for i := 1; i <= 100; i++ {
		script.WriteString(usageLine(i, 1000))
	}
	go in.Feed(strings.NewReader(script.String()))

	var out syncBuf
	var lg logSink
	res := Run(context.Background(), h.config(false, []string{"cat"}, in, &out, &lg))
	if !res.Exited || res.Code != 0 {
		t.Fatalf("应正常退出：%+v\n%s", res, lg.dump())
	}

	got := out.String()
	if len(got) >= script.Len()/2 {
		t.Fatalf("回传未瘦身：in=%d out=%d", script.Len(), len(got))
	}
	sum := sha256.Sum256([]byte(big))
	if !strings.Contains(got, "[bridge-truncated") ||
		!strings.Contains(got, "sha256="+hex.EncodeToString(sum[:])) {
		t.Fatalf("缺少 wire 截断标记/hash：%.300q", got)
	}
	if n := strings.Count(got, `"usage_update"`); n < 1 || n > 2 {
		t.Fatalf("usage_update 应降频到 1-2 条（首条+末条），got %d", n)
	}
	if !strings.Contains(got, `"tool_call_update"`) {
		t.Fatal("工具结果行本身不应被丢")
	}

	// 全文在执行端 wire artifact（zstd，文件名=sha256），可完整取回；
	// 控制面 spool 不再持有原文（不重复截的代价/契约）。
	artPath := filepath.Join(wireArtifacts, hex.EncodeToString(sum[:])+".zst")
	payload, err := os.ReadFile(artPath)
	if err != nil {
		t.Fatalf("wire artifact 不存在：%v", err)
	}
	dec, err := zstd.NewReader(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer dec.Close()
	full, err := dec.DecodeAll(payload, nil)
	if err != nil || string(full) != big {
		t.Fatalf("wire artifact 取回不一致：err=%v len=%d want=%d", err, len(full), len(big))
	}
}

// 16KiB 默认帽端到端冒烟（非 unit）：真实 pump + 执行端 server 跑 cat，
// 200KiB 工具结果在隧道前被截断、落盘可取回。日志给出截断前后字节原文，
// 供结算报告引用：go test ./internal/sessionclient -run TestPumpCapsToolResult16KiBEndToEnd -v
func TestPumpCapsToolResult16KiBEndToEnd(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("BRIDGE_SESSION_TMP", tmp)
	t.Setenv("BRIDGE_ACP_TOOL_RESULT_MAX_BYTES", "") // 空=走默认 16KiB
	t.Setenv("BRIDGE_ACP_TOOL_RESULT_CAP", "")

	h := newHarness(t, server.Config{})
	in := NewInput(8 << 20)
	big := strings.Repeat("A", 200<<10) + "\nTAIL-MARKER-DONE\n"
	script := toolResultLine("tc-16k", big)
	go in.Feed(strings.NewReader(script))

	var out syncBuf
	var lg logSink
	res := Run(context.Background(), h.config(false, []string{"cat"}, in, &out, &lg))
	if !res.Exited || res.Code != 0 {
		t.Fatalf("应正常退出：%+v\n%s", res, lg.dump())
	}
	got := out.String()
	first := strings.SplitN(got, "\n", 2)[0]
	var upd struct {
		Params struct {
			Update map[string]any `json:"update"`
		} `json:"params"`
	}
	if err := json.Unmarshal([]byte(first), &upd); err != nil {
		t.Fatalf("回传首行不是合法 JSON：%v", err)
	}
	envText := tdTextOf(t, upd.Params.Update)
	if len(envText) > 16<<10 {
		t.Fatalf("默认帽未生效：信封 %d > 16384", len(envText))
	}
	if !strings.Contains(envText, "bridge truncated") {
		t.Fatalf("缺少截断摘要：%.300q", envText)
	}
	t.Logf("before_bytes=%d after_bytes=%d", len(script), len(first))
	t.Logf("before_prefix=%q", script[:120])
	t.Logf("after_prefix=%q", first[:120])
	t.Logf("after_suffix=%q", first[len(first)-120:])

	var env map[string]any
	if err := json.Unmarshal([]byte(envText), &env); err != nil {
		t.Fatalf("信封不是合法 JSON：%v", err)
	}
	id, _ := env["artifact_id"].(string)
	p := spoolPathFrom(t, envText)
	if p == "" {
		t.Fatalf("信封没有 spool 路径：%.300q", envText)
	}
	root := filepath.Dir(filepath.Dir(filepath.Dir(p)))
	full, err := fetchToolArtifact(root, "s1", id)
	if err != nil || string(full) != big {
		t.Fatalf("artifact 取回不一致：err=%v len=%d want=%d", err, len(full), len(big))
	}
}
