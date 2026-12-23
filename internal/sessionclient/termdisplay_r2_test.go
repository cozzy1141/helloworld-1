package sessionclient

import (
	"strings"
	"testing"
)

// 旧实现每到一个节流点就重发累积全文，最终再发一次：注入字节远大于原始输出。
// 该夹具在旧代码上是红的（注入 > 原始），r2 改为只发增量后为绿。
func TestTermDisplayNoDuplicateAmplification(t *testing.T) {
	const id = "amp-1"
	tr := newTermDisplay()
	tr.feed([]byte(tdToolCallLine(id, "big")))

	raw := 0
	injected := 0
	for i := 0; i < 4; i++ {
		chunk := strings.Repeat(string(rune('a'+i)), 1000)
		raw += len(chunk)
		line := tr.feed([]byte(tdUpdateLine(id, "in_progress", tdOutMeta(id, chunk))))
		upd := tdParseUpdate(t, strings.TrimSuffix(string(line), "\n"))
		if len(tdContentText(t, upd)) > 0 {
			injected += len(tdTextOf(t, upd))
		}
	}
	line := tr.feed([]byte(tdUpdateLine(id, "completed", "")))
	upd := tdParseUpdate(t, strings.TrimSuffix(string(line), "\n"))
	if len(tdContentText(t, upd)) > 0 {
		injected += len(tdTextOf(t, upd))
	}
	if injected > raw {
		t.Fatalf("注入 %d 字节 > 原始 %d 字节：同一内容被重复回传", injected, raw)
	}
}

// 旧实现有 256KB 的估算帽；r2 默认 0=不限，大输出不再被静默截断。
// 该夹具在旧代码上是红的（出现 truncated 标注且长度封顶）。
func TestTermDisplayNoEstimatedCap(t *testing.T) {
	const id = "cap-2"
	tr := newTermDisplay()
	tr.feed([]byte(tdToolCallLine(id, "big")))
	big := strings.Repeat("x", 300<<10)
	line := tr.feed([]byte(tdUpdateLine(id, "in_progress", tdOutMeta(id, big))))
	upd := tdParseUpdate(t, strings.TrimSuffix(string(line), "\n"))
	txt := tdTextOf(t, upd)
	if strings.Contains(txt, "truncated") {
		t.Fatalf("默认 0=不限时不应截断，got len=%d tail=%.80q", len(txt), txt[len(txt)-80:])
	}
	if len(txt) != len(big) {
		t.Fatalf("注入长度=%d，期望完整 %d", len(txt), len(big))
	}
}
