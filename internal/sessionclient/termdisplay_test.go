package sessionclient

import (
	"encoding/json"
	"strings"
	"testing"
)

// tdParseUpdate 解析一行并返回 params.update（map 形态），解析失败 t.Fatal。
func tdParseUpdate(t *testing.T, line string) map[string]any {
	t.Helper()
	var top struct {
		Params struct {
			Update map[string]any `json:"update"`
		} `json:"params"`
	}
	if err := json.Unmarshal([]byte(line), &top); err != nil {
		t.Fatalf("变换后行不是合法 JSON：%v\n%q", err, line)
	}
	if top.Params.Update == nil {
		t.Fatalf("变换后行没有 params.update：%q", line)
	}
	return top.Params.Update
}

// tdContentItems 返回 update.content 条目数组的原始 JSON 文本（便于断言无 terminal）。
func tdContentText(t *testing.T, upd map[string]any) []map[string]any {
	t.Helper()
	raw, ok := upd["content"]
	if !ok {
		return nil
	}
	arr, ok := raw.([]any)
	if !ok {
		t.Fatalf("content 不是数组：%#v", raw)
	}
	out := make([]map[string]any, 0, len(arr))
	for _, it := range arr {
		m, _ := it.(map[string]any)
		out = append(out, m)
	}
	return out
}

// tdTextOf 取第 0 个 content 条目的文本（{type:content,content:{type:text,text}} 形态）。
func tdTextOf(t *testing.T, upd map[string]any) string {
	t.Helper()
	items := tdContentText(t, upd)
	if len(items) == 0 {
		t.Fatalf("content 为空，update=%v", upd)
	}
	inner, _ := items[0]["content"].(map[string]any)
	txt, _ := inner["text"].(string)
	return txt
}

func tdToolCallLine(id, title string) string {
	return `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"` + id +
		`","title":"` + title + `","kind":"execute","status":"pending","content":[{"type":"terminal","terminalId":"` + id + `"}]}}}` + "\n"
}

func tdUpdateLine(id, status string, meta string) string {
	s := `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"` + id + `","status":"` + status + `"`
	if meta != "" {
		s += `,"_meta":` + meta
	}
	return s + `}}}` + "\n"
}

func tdOutMeta(id, data string) string {
	b, _ := json.Marshal(data)
	return `{"terminal_output":{"terminal_id":"` + id + `","data":` + string(b) + `}}`
}

func tdExitMeta(id string, code int) string {
	return `{"terminal_exit":{"terminal_id":"` + id + `","exit_code":` + string(rune('0'+code)) + `,"signal":null}}`
}

// pi 序列：tool_call terminal + 无 rawInput → 两段 terminal_output →
// terminal_exit failed。变换后须有 rawInput.command、content 文本全文、无 terminal 项。
func TestTermDisplayPiSequence(t *testing.T) {
	const id = "2b50af28-b20e-4d4c-b3b6-88025c4c845e"
	tr := newTermDisplay()
	lines := []string{
		tdToolCallLine(id, "ls -la /tmp"),
		tdUpdateLine(id, "in_progress", tdOutMeta(id, "hello ")),
		tdUpdateLine(id, "in_progress", tdOutMeta(id, "world\n")),
		tdUpdateLine(id, "failed", tdExitMeta(id, 1)),
	}
	var out strings.Builder
	for _, ln := range lines {
		out.Write(tr.feed([]byte(ln)))
	}
	got := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
	if len(got) != 4 {
		t.Fatalf("行数=%d，期望 4：\n%s", len(got), out.String())
	}
	if strings.Contains(out.String(), `"terminal"`) {
		t.Fatalf("变换后不应再有 terminal content 项：\n%s", out.String())
	}

	// tool_call：合成 rawInput.command == title，terminal 项移除。
	u0 := tdParseUpdate(t, got[0])
	ri, _ := u0["rawInput"].(map[string]any)
	if ri["command"] != "ls -la /tmp" {
		t.Fatalf("tool_call rawInput=%v，期望 command=ls -la /tmp", u0["rawInput"])
	}
	if _, has := u0["content"]; has {
		t.Fatalf("tool_call 只剩 terminal 项时应去掉 content 字段，got %v", u0["content"])
	}

	// 增量注入：每次只发尚未发送的片段，拼接后等于完整文本一次。
	u1 := tdParseUpdate(t, got[1])
	if txt := tdTextOf(t, u1); txt != "hello " {
		t.Fatalf("第一次增量=%q，期望 hello ", txt)
	}
	u2 := tdParseUpdate(t, got[2])
	if txt := tdTextOf(t, u2); txt != "world\n" {
		t.Fatalf("第二次增量=%q，期望 world\\n", txt)
	}

	// 最终更新：只发退出码行（内容已增量发过），不重复全文。
	u3 := tdParseUpdate(t, got[3])
	text := tdTextOf(t, u3)
	want := "\n\nCommand exited with code 1"
	if text != want {
		t.Fatalf("最终 content 文本=%q，期望 %q", text, want)
	}
	all := tdTextOf(t, u1) + tdTextOf(t, u2) + text
	if full := "hello world\n\n\nCommand exited with code 1"; all != full {
		t.Fatalf("增量拼接=%q，期望完整文本 %q", all, full)
	}
	if _, has := u3["rawOutput"]; has {
		t.Fatalf("内容已增量回传时 rawOutput 不应重复全文，got %v", u3["rawOutput"])
	}
	items := tdContentText(t, u3)
	if len(items) != 1 || items[0]["type"] != "content" {
		t.Fatalf("最终 content 应为单个 text 条目，got %v", items)
	}
	meta, _ := u3["_meta"].(map[string]any)
	tex, _ := meta["terminal_exit"].(map[string]any)
	if tex["exit_code"] != float64(1) {
		t.Fatalf("_meta.terminal_exit 应原样保留，got %v", u3["_meta"])
	}

	// 重复最终更新（同 id、无新数据）：不重复注入（已发标记）。
	dup := string(tr.feed([]byte(tdUpdateLine(id, "failed", tdExitMeta(id, 1)))))
	uDup := tdParseUpdate(t, strings.TrimSuffix(dup, "\n"))
	if _, has := uDup["content"]; has {
		t.Fatalf("重复最终更新不应再次注入 content，got %v（行 %s）", uDup["content"], dup)
	}
}

// qoder 序列：适配器自带 rawInput；最终 update content=[terminal] +
// rawOutput 字符串。变换后 content 须为文本、rawOutput 保持不变。
func TestTermDisplayQoderSequence(t *testing.T) {
	const id = "call_00_6GReK6DlIOQFEPQvNP9r4180"
	t.Run("有累积时以累积为准", func(t *testing.T) {
		tr := newTermDisplay()
		toolCall := `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"` + id +
			`","title":"echo hi","kind":"execute","status":"pending","rawInput":{"command":"echo hi"},"content":[{"type":"terminal","terminalId":"` + id + `"}]}}}` + "\n"
		final := `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"` + id +
			`","status":"completed","content":[{"type":"terminal","terminalId":"` + id + `"}],"rawOutput":"hi\n","_meta":{"terminal_exit":{"terminal_id":"` + id + `","exit_code":0,"signal":null}}}}}` + "\n"
		var out strings.Builder
		out.Write(tr.feed([]byte(toolCall)))
		out.Write(tr.feed([]byte(tdUpdateLine(id, "in_progress", tdOutMeta(id, "hi\n")))))
		out.Write(tr.feed([]byte(final)))

		got := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
		if len(got) != 3 {
			t.Fatalf("行数=%d，期望 3：\n%s", len(got), out.String())
		}
		if strings.Contains(out.String(), `"terminal"`) {
			t.Fatalf("不应再有 terminal content 项：\n%s", out.String())
		}
		u0 := tdParseUpdate(t, got[0])
		ri, _ := u0["rawInput"].(map[string]any)
		if ri["command"] != "echo hi" {
			t.Fatalf("已有 rawInput 不应被改写，got %v", u0["rawInput"])
		}
		uM := tdParseUpdate(t, got[1])
		if txt := tdTextOf(t, uM); txt != "hi\n" {
			t.Fatalf("增量 content 文本=%q，期望 hi\\n", txt)
		}
		uF := tdParseUpdate(t, got[2])
		if _, has := uF["content"]; has {
			t.Fatalf("最终更新无新内容时不应重复注入，got %v", uF["content"])
		}
		if uF["rawOutput"] != "hi\n" {
			t.Fatalf("已有 rawOutput 应保持不变，got %v", uF["rawOutput"])
		}
	})

	t.Run("无累积时以 rawOutput 为文本源", func(t *testing.T) {
		tr := newTermDisplay()
		final := `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"` + id +
			`","status":"completed","content":[{"type":"terminal","terminalId":"` + id + `"}],"rawOutput":"only-raw\n"}}}` + "\n"
		got := string(tr.feed([]byte(final)))
		uF := tdParseUpdate(t, strings.TrimSuffix(got, "\n"))
		if txt := tdTextOf(t, uF); txt != "only-raw\n" {
			t.Fatalf("content 文本=%q，期望 rawOutput 内容", txt)
		}
		if strings.Contains(got, `"terminal"`) {
			t.Fatalf("不应再有 terminal 项：%s", got)
		}
	})
}

// claude 序列：已有 content 文本的更新整行不被改动。
func TestTermDisplayClaudeSequenceUnchanged(t *testing.T) {
	tr := newTermDisplay()
	lines := []string{
		`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-claude","title":"Shell: grep foo","kind":"execute","status":"pending","rawInput":{"command":"grep foo"}}}}` + "\n",
		`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-claude","status":"in_progress","content":[{"type":"content","content":{"type":"text","text":"foo\n"}}]}}}` + "\n",
		`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-claude","status":"completed","content":[{"type":"content","content":{"type":"text","text":"foo\nbar\n"}}]}}}` + "\n",
	}
	for i, ln := range lines {
		if got := string(tr.feed([]byte(ln))); got != ln {
			t.Fatalf("第 %d 行应原样透传：\n got %q\nwant %q", i, got, ln)
		}
	}
}

// 一行被切成多个 WS 帧（feed 分片）仍正确变换：半行不出、拼完才出。
func TestTermDisplaySplitAcrossFrames(t *testing.T) {
	const id = "split-1"
	tr := newTermDisplay()
	toolCall := tdToolCallLine(id, "echo split")
	final := tdUpdateLine(id, "completed", `{"terminal_output":{"terminal_id":"`+id+`","data":"split-ok\n"},"terminal_exit":{"terminal_id":"`+id+`","exit_code":0}}`)

	// tool_call 行切三段。
	third := len(toolCall) / 3
	if got := tr.feed([]byte(toolCall[:third])); len(got) != 0 {
		t.Fatalf("半行不应产出，got %q", got)
	}
	if got := tr.feed([]byte(toolCall[third : 2*third])); len(got) != 0 {
		t.Fatalf("半行不应产出，got %q", got)
	}
	gotCall := string(tr.feed([]byte(toolCall[2*third:])))
	u := tdParseUpdate(t, strings.TrimSuffix(gotCall, "\n"))
	ri, _ := u["rawInput"].(map[string]any)
	if ri["command"] != "echo split" {
		t.Fatalf("切帧拼行后 tool_call 应正确变换，got %q", gotCall)
	}

	// 最终更新行切两段（首段还粘着截断点，次段带换行）。
	half := len(final) / 2
	if got := tr.feed([]byte(final[:half])); len(got) != 0 {
		t.Fatalf("半行不应产出，got %q", got)
	}
	got := string(tr.feed([]byte(final[half:])))
	uF := tdParseUpdate(t, strings.TrimSuffix(got, "\n"))
	if txt := tdTextOf(t, uF); txt != "split-ok\n" {
		t.Fatalf("切帧拼行后最终文本=%q，期望 split-ok", txt)
	}
}

// 非 JSON 行、解析失败行、非 session/update 行原样透传。
func TestTermDisplayPassthrough(t *testing.T) {
	tr := newTermDisplay()
	cases := []string{
		"plain log line\n",
		"no newline plain text", // 普通文本半行：立即直通
		"{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"ok\":true}}\n",
		"{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"s\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"hi\"}}}}\n",
		"{\"jsonrpc\": broken json\n",
		"\n",
	}
	for _, c := range cases {
		if got := string(tr.feed([]byte(c))); got != c {
			t.Fatalf("应原样透传：\n got %q\nwant %q", got, c)
		}
	}
	// 两帧拼成的普通文本（有换行收尾）字节不变。
	if got := string(tr.feed([]byte("hel"))) + string(tr.feed([]byte("lo\n"))); got != "hello\n" {
		t.Fatalf("普通文本拼帧应字节一致，got %q", got)
	}
}

// 增量回传：每段只发一次，重复片段用引用，最终不重发全文。
func TestTermDisplayDeltaNoDuplicate(t *testing.T) {
	const id = "throttle-1"
	tr := newTermDisplay()
	tr.feed([]byte(tdToolCallLine(id, "yes | head -c 5000")))

	var got strings.Builder
	for _, chunk := range []string{strings.Repeat("a", 100), strings.Repeat("b", 2000), strings.Repeat("c", 10)} {
		u := tdParseUpdate(t, strings.TrimSuffix(string(tr.feed([]byte(tdUpdateLine(id, "in_progress", tdOutMeta(id, chunk))))), "\n"))
		got.WriteString(tdTextOf(t, u))
	}
	if want := 100 + 2000 + 10; got.Len() != want {
		t.Fatalf("增量总长=%d，期望 %d（不重复全文）", got.Len(), want)
	}

	final := tdUpdateLine(id, "failed", `{"terminal_output":{"terminal_id":"`+id+`","data":"Command exited with code 1\n"},"terminal_exit":{"terminal_id":"`+id+`","exit_code":1}}`)
	uF := tdParseUpdate(t, strings.TrimSuffix(string(tr.feed([]byte(final))), "\n"))
	txt := tdTextOf(t, uF)
	if txt != "Command exited with code 1\n" {
		t.Fatalf("最终增量=%q，期望只带退出码行", txt)
	}
	if n := strings.Count(got.String()+txt, "Command exited with code"); n != 1 {
		t.Fatalf("退出行出现 %d 次", n)
	}
}

// 阈值来自显式配置：超过 MaxInjectBytes 时截断为头+尾+省略计数，
// 达到实测 BreakerBytes 后熔断，只发一次摘要并停止灌入。
func TestTermDisplayTruncateBreaker(t *testing.T) {
	const id = "cap-1"
	tr := newTermDisplayWithPolicy(TermDisplayPolicy{
		MaxInjectBytes: ByteLimit{Bytes: 1 << 10, Source: "test:explicit", ReviewAt: 1 << 10},
		BreakerBytes:   ByteLimit{Bytes: 64 << 10, Source: "test:measured", ReviewAt: 64 << 10},
	})
	tr.feed([]byte(tdToolCallLine(id, "big")))

	// 8KB 块：注入被截断到 ~1KB，带 omitted 计数。
	chunk := strings.Repeat("x", 8<<10)
	u1 := tdParseUpdate(t, strings.TrimSuffix(string(tr.feed([]byte(tdUpdateLine(id, "in_progress", tdOutMeta(id, chunk))))), "\n"))
	txt := tdTextOf(t, u1)
	if len(txt) > (1<<10)+160 {
		t.Fatalf("注入文本超限：len=%d", len(txt))
	}
	if !strings.Contains(txt, "bridge-truncated") || !strings.Contains(txt, "omitted=") {
		t.Fatalf("截断应带 omitted 计数：%.120q", txt)
	}

	// 同内容再来一次：引用替代重复全文。
	u2 := tdParseUpdate(t, strings.TrimSuffix(string(tr.feed([]byte(tdUpdateLine(id, "in_progress", tdOutMeta(id, chunk))))), "\n"))
	if txt2 := tdTextOf(t, u2); !strings.HasPrefix(txt2, "[bridge-repeat") {
		t.Fatalf("同内容应去重引用，got %.120q", txt2)
	}

	// 继续灌入直到熔断（64KB），之后只发一次摘要。
	var summary string
	for i := 0; i < 12; i++ {
		line := string(tr.feed([]byte(tdUpdateLine(id, "in_progress", tdOutMeta(id, chunk)))))
		if strings.Contains(line, "bridge-breaker") {
			summary = tdTextOf(t, tdParseUpdate(t, strings.TrimSuffix(line, "\n")))
		}
	}
	if summary == "" || !strings.Contains(summary, "omitted=") {
		t.Fatalf("熔断后应发有界摘要，got %.160q", summary)
	}

	// 最终更新不再重发全文。
	uF := tdParseUpdate(t, strings.TrimSuffix(string(tr.feed([]byte(tdUpdateLine(id, "completed", tdExitMeta(id, 0))))), "\n"))
	if _, has := uF["content"]; has {
		t.Fatalf("熔断后最终更新不应再灌入内容，got %v", uF["content"])
	}
}

// 同 id 复用（新 tool_call 再次出现）按新调用处理：累积重置。
func TestTermDisplayIDReuseAfterFinal(t *testing.T) {
	const id = "reuse-1"
	tr := newTermDisplay()
	tr.feed([]byte(tdToolCallLine(id, "first")))
	tr.feed([]byte(tdUpdateLine(id, "completed", tdOutMeta(id, "first-out"))))
	// 新 tool_call 同 id。
	tr.feed([]byte(tdToolCallLine(id, "second")))
	l := string(tr.feed([]byte(tdUpdateLine(id, "completed", tdOutMeta(id, "second-out")))))
	u := tdParseUpdate(t, strings.TrimSuffix(l, "\n"))
	if txt := tdTextOf(t, u); txt != "second-out" {
		t.Fatalf("同 id 新调用的累积应重置，got %q", txt)
	}
}
