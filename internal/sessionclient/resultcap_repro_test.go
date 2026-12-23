package sessionclient

import (
	"encoding/json"
	"strings"
	"testing"
)

// toolResultLine 造一行带大工具结果的 session/update（content 文本形态）。
func toolResultLine(id, text string) string {
	item, _ := json.Marshal(map[string]any{
		"type":    "content",
		"content": map[string]any{"type": "text", "text": text},
	})
	upd, _ := json.Marshal(map[string]any{
		"sessionUpdate": "tool_call_update",
		"toolCallId":    id,
		"status":        "completed",
		"content":       []json.RawMessage{item},
	})
	top, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "method": "session/update",
		"params": map[string]any{"sessionId": "s1", "update": json.RawMessage(upd)},
	})
	return string(top) + "\n"
}

func usageLine(used, size int) string {
	return `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"usage_update","used":` +
		usageInt(used) + `,"size":` + usageInt(size) + `}}}` + "\n"
}

func usageInt(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

// TestToolResultReturnCapRepro 复现：1MiB 工具结果全量回传下游。
// 修复后应只回传截断+摘要+落盘引用（远小于原文）。
func TestToolResultReturnCapRepro(t *testing.T) {
	big := strings.Repeat("A", 1<<20)
	line := toolResultLine("tc-big", big)
	tr := newTermDisplay()
	out := tr.feed([]byte(line))
	t.Logf("return bytes: in=%d out=%d", len(line), len(out))
	if len(out) >= len(line)/2 {
		t.Fatalf("大工具结果全量回传：in=%d out=%d（应为截断后的摘要）", len(line), len(out))
	}
}

// TestUsageUpdateReturnRepro 复现：连续 200 条 usage_update 全部回传。
// 修复后应按时间/变化降频（保留首条、满额与周期点）。
func TestUsageUpdateReturnRepro(t *testing.T) {
	tr := newTermDisplay()
	lines := 0
	for i := 1; i <= 200; i++ {
		if out := tr.feed([]byte(usageLine(i, 1000))); len(out) > 0 {
			lines += strings.Count(string(out), "\n")
		}
	}
	t.Logf("usage_update lines returned: %d/200", lines)
	if lines > 10 {
		t.Fatalf("usage_update 未降频：%d/200 行回传", lines)
	}
}
