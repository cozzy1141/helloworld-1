package transcriptz

import (
	"strings"
	"testing"
)

func wireCfg() TruncateConfig {
	return TruncateConfig{
		MaxBytes: 16384, MaxBytesSource: "test", ReviewAtBytes: 16384,
		NoDedup: true,
	}
}

func toolLine(id, text string) string {
	return `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"tool_call_update","toolCallId":"` + id + `","content":[{"type":"content","content":{"type":"text","text":"` + text + `"}}]}}}` + "\n"
}

// wire 模式只截断不去重：重复的大结果每条自包含头尾+标记，不变 repeat 引用。
func TestNoDedupRepeatStaysSelfContained(t *testing.T) {
	p, err := NewProcessor(wireCfg())
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	big := strings.Repeat("A", 50000)
	for i := 0; i < 2; i++ {
		out, err := p.ProcessLine([]byte(toolLine("t1", big)))
		if err != nil {
			t.Fatal(err)
		}
		s := string(out)
		if strings.Contains(s, "bridge-repeat") || strings.Contains(s, "bridge-delta") {
			t.Fatalf("round %d: NoDedup emitted reference: %.200s", i, s)
		}
		if !strings.Contains(s, "[bridge-truncated") || !strings.Contains(s, strings.Repeat("A", 1000)) {
			t.Fatalf("round %d: not self-contained truncation", i)
		}
	}
	if p.Stats().Deduped != 0 || p.Stats().Delta != 0 {
		t.Fatalf("stats=%+v", p.Stats())
	}
}

// 落盘侧不重复截：wire 已截断的行（默认 marker）原样通过；二次 Process 幂等。
func TestAlreadyWireTruncatedNotRetruncated(t *testing.T) {
	big := strings.Repeat("B", 50000)
	wire, err := NewProcessor(wireCfg())
	if err != nil {
		t.Fatal(err)
	}
	defer wire.Close()
	once, err := wire.ProcessLine([]byte(toolLine("t1", big)))
	if err != nil {
		t.Fatal(err)
	}
	// 落盘侧默认配置（更小阈值）也不得再截 wire 信封。
	disk, err := NewProcessor(TruncateConfig{
		MaxBytes: 4096, MaxBytesSource: "test", ReviewAtBytes: 4096,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer disk.Close()
	twice, err := disk.ProcessLine(once)
	if err != nil {
		t.Fatal(err)
	}
	if string(twice) != string(once) {
		t.Fatalf("落盘侧重复截断: once=%d twice=%d", len(once), len(twice))
	}
	// 控制面 resultcap 信封（bridge truncated）同样受默认 marker 保护。
	env := toolLine("t2", "[bridge truncated: kind=text original=99999B sha256=abc] "+strings.Repeat("C", 50000))
	out, err := disk.ProcessLine([]byte(env))
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != env {
		t.Fatal("resultcap envelope retruncated by default markers")
	}
}
