package server

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func wireToolLine(text string) string {
	return `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"` + text + `"}}]}}}` + "\n"
}

// 执行端 wire 侧：超阈值工具结果入环/上隧道前截断，头尾+标记+原长+hash 齐全。
func TestWireCapTruncatesBigToolResult(t *testing.T) {
	t.Setenv("BRIDGE_WIRE_TOOL_ARTIFACT_DIR", t.TempDir())
	w := newWireCapper("sess1")
	if w == nil {
		t.Fatal("wire capper nil: 默认应开")
	}
	big := strings.Repeat("A", 60000) + "MIDDLE" + strings.Repeat("B", 60000)
	out := string(w.feed([]byte(wireToolLine(big))))
	if len(out) > 20<<10 {
		t.Fatalf("wire line still %d bytes, want <=20KiB", len(out))
	}
	sum := sha256.Sum256([]byte(big))
	for _, want := range []string{
		"[bridge-truncated", "sha256=" + hex.EncodeToString(sum[:]),
		fmt.Sprintf("bytes=%d", len(big)), "omitted=",
		strings.Repeat("A", 1000), strings.Repeat("B", 1000),
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("wire output missing %q (len=%d)", want, len(out))
		}
	}
	if strings.Contains(out, "MIDDLE") {
		t.Fatal("middle should be elided")
	}
	st := w.stats()
	if st.Truncated != 1 || st.OmittedBytes == 0 {
		t.Fatalf("stats=%+v", st)
	}
}

// 小结果/非工具行/marker 行逐字节不变；分片喂入与整行等价；flush 不丢尾。
func TestWireCapPassthroughAndChunking(t *testing.T) {
	t.Setenv("BRIDGE_WIRE_TOOL_ARTIFACT_DIR", t.TempDir())
	small := wireToolLine("hello")
	plain := "plain log line\nsecond\n"
	marker := wireToolLine("SMOKE " + strings.Repeat("x", 60000))
	agent := `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"` + strings.Repeat("y", 60000) + `"}}}}` + "\n"
	for _, in := range []string{small, plain, marker, agent} {
		w := newWireCapper("sess2")
		if got := string(w.feed([]byte(in))); got != in {
			t.Fatalf("passthrough changed bytes: in %d out %d", len(in), len(got))
		}
	}
	// 分片：大工具行拆成 7 字节碎片，结果仍截断且与整行一致。
	big := strings.Repeat("C", 50000)
	line := wireToolLine(big)
	whole := string(newWireCapper("sess3").feed([]byte(line)))
	w := newWireCapper("sess3")
	var got strings.Builder
	for i := 0; i < len(line); i += 7 {
		end := i + 7
		if end > len(line) {
			end = len(line)
		}
		got.Write(w.feed([]byte(line[i:end])))
	}
	if got.String() != whole {
		t.Fatal("chunked feed differs from whole-line feed")
	}
	// 无换行尾巴 flush 原样出（不丢行）。
	w2 := newWireCapper("sess4")
	if out := w2.feed([]byte(`{"partial":true}`)); len(out) != 0 {
		t.Fatalf("partial JSON line should buffer, got %q", out)
	}
	if out := string(w2.flush()); out != `{"partial":true}` {
		t.Fatalf("flush=%q", out)
	}
	// 普通文本半行立即直通（交互流不等待换行）。
	w3 := newWireCapper("sess5")
	if out := string(w3.feed([]byte("prompt> "))); out != "prompt> " {
		t.Fatalf("plain partial should pass through, got %q", out)
	}
}

// env 可调：off 全直通；自定义阈值生效。
func TestWireCapEnv(t *testing.T) {
	t.Setenv("BRIDGE_WIRE_TOOL_ARTIFACT_DIR", t.TempDir())
	big := strings.Repeat("D", 60000)
	t.Setenv("BRIDGE_WIRE_TOOL_CAP", "off")
	if w := newWireCapper("sess6"); w != nil {
		t.Fatal("BRIDGE_WIRE_TOOL_CAP=off should disable")
	}
	t.Setenv("BRIDGE_WIRE_TOOL_CAP", "on")
	t.Setenv("BRIDGE_WIRE_TOOL_MAX_BYTES", "4096")
	w := newWireCapper("sess7")
	out := string(w.feed([]byte(wireToolLine(big))))
	if len(out) > 6<<10 {
		t.Fatalf("custom cap 4096: wire line %d bytes", len(out))
	}
	// 字节后缀与控制面 parseByteSize 同口径（4KB=4096），不能静默回默认。
	t.Setenv("BRIDGE_WIRE_TOOL_MAX_BYTES", "4KB")
	out = string(newWireCapper("sess7").feed([]byte(wireToolLine(big))))
	if len(out) > 6<<10 {
		t.Fatalf("custom cap 4KB: wire line %d bytes", len(out))
	}
	// 控制面同名 env 带后缀时 wire 取较小者同样生效。
	t.Setenv("BRIDGE_WIRE_TOOL_MAX_BYTES", "")
	t.Setenv("BRIDGE_ACP_TOOL_RESULT_MAX_BYTES", "4KB")
	out = string(newWireCapper("sess7").feed([]byte(wireToolLine(big))))
	if len(out) > 6<<10 {
		t.Fatalf("acp cap 4KB: wire line %d bytes", len(out))
	}
}

// artifact 默认落会话临时目录（随租约清理），不散落系统 /tmp。
func TestWireCapArtifactDirSessionTmp(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("BRIDGE_WIRE_TOOL_ARTIFACT_DIR", "")
	t.Setenv("BRIDGE_SESSION_TMP", tmp)
	w := newWireCapper("sess8")
	big := strings.Repeat("E", 60000)
	w.feed([]byte(wireToolLine(big)))
	sum := sha256.Sum256([]byte(big))
	p := filepath.Join(tmp, "bridge-wire-artifacts", "sess8", hex.EncodeToString(sum[:])+".zst")
	if _, err := os.Stat(p); err != nil {
		t.Fatalf("wire artifact not under session tmp: %v", err)
	}
}
