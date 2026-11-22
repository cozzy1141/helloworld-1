package pathrewrite

import (
	"bytes"
	"io"
	"strings"
	"testing"
)

func mapper(reverse bool) *Mapper {
	return New(map[string]string{"/home/collin": "/work"}, reverse)
}

func TestRewritePathFields(t *testing.T) {
	m := mapper(false)
	in := `{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/home/collin/bridge","additionalDirectories":["/home/collin/shared"],"mcpServers":{"x":{"command":"/home/collin/bin/mcp","args":["--root","/home/collin/bridge"]}},"terminal":{"cwd":"/home/collin/tmp","command":"echo /home/collin/x"}}}`
	out := string(m.RewriteLine([]byte(in + "\n")))
	for _, want := range []string{`"/work/bridge"`, `"/work/shared"`, `"/work/bin/mcp"`, `"/work/tmp"`} {
		if !strings.Contains(out, want) {
			t.Fatalf("缺少 %s:\n%s", want, out)
		}
	}
	// 参数中间的路径不改；只有整个 command/arg 是映射路径时才改。
	if !strings.Contains(out, `"echo /home/collin/x"`) {
		t.Fatalf("命令文本不应被改：\n%s", out)
	}
	if !strings.HasSuffix(out, "\n") {
		t.Fatal("换行应保留")
	}
}

func TestRewriteReverseAndURI(t *testing.T) {
	m := mapper(true)
	in := `{"jsonrpc":"2.0","id":1,"result":{"cwd":"/work/bridge","uri":"file:///work/bridge/a.txt","locations":[{"path":"/work/x"}]}}`
	out := string(m.RewriteLine([]byte(in)))
	for _, want := range []string{`"/home/collin/bridge"`, `"file:///home/collin/bridge/a.txt"`, `"/home/collin/x"`} {
		if !strings.Contains(out, want) {
			t.Fatalf("缺少 %s:\n%s", want, out)
		}
	}
}

func TestContentAndNonRPCUntouched(t *testing.T) {
	m := mapper(false)
	in := `{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"content":[{"type":"text","text":"/home/collin/bridge 是路径"}]}}`
	if out := string(m.RewriteLine([]byte(in))); out != in {
		t.Fatalf("用户内容被改：%s", out)
	}
	raw := "not json /home/collin/bridge\n"
	if out := string(m.RewriteLine([]byte(raw))); out != raw {
		t.Fatalf("非 JSON 被改：%q", out)
	}
	// 不是 JSON-RPC 的普通 JSON 也不动。
	plain := `{"path":"/home/collin/x"}`
	if out := string(m.RewriteLine([]byte(plain))); out != plain {
		t.Fatalf("非 RPC JSON 被改：%s", out)
	}
}

func TestPrefixBoundary(t *testing.T) {
	m := mapper(false)
	for in, want := range map[string]string{
		"/home/collin":        "/work",
		"/home/collin/a":      "/work/a",
		"/home/collin2/a":     "/home/collin2/a",
		"/home/collin/bridge": "/work/bridge",
	} {
		if got, _ := m.Path(in); got != want {
			t.Fatalf("%q -> %q want %q", in, got, want)
		}
	}
}

func TestReaderSplitAndWriterSplit(t *testing.T) {
	m := mapper(false)
	line := `{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/home/collin/bridge"}}` + "\n"
	r := NewReader(strings.NewReader(line[:20]+line[20:]), m)
	got, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(got), `"/work/bridge"`) {
		t.Fatalf("reader 未改写：%s", got)
	}

	var buf bytes.Buffer
	w := NewWriter(&buf, mapper(true))
	// 分片写入，模拟 WS 帧边界。
	for _, p := range [][]byte{[]byte(`{"jsonrpc":"2.0","id":1,"result":{"cwd":"/wor`), []byte(`k/bridge"}}`), []byte("\n")} {
		if _, err := w.Write(p); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Flush(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), `"/home/collin/bridge"`) {
		t.Fatalf("writer 未改写：%s", buf.String())
	}
}

func TestWriterFlushWithoutNewline(t *testing.T) {
	var buf bytes.Buffer
	w := NewWriter(&buf, mapper(true))
	_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"cwd":"/work/x"}}`))
	if buf.Len() != 0 {
		t.Fatalf("未换行前不应输出：%q", buf.String())
	}
	if err := w.Flush(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), `"/home/collin/x"`) {
		t.Fatalf("flush 未改写：%s", buf.String())
	}
}

func TestEmptyMapperPassthrough(t *testing.T) {
	m := New(nil, false)
	if !m.Empty() {
		t.Fatal("空 map 应为 Empty")
	}
	in := []byte(`{"jsonrpc":"2.0","id":1,"result":{"cwd":"/x"}}` + "\n")
	if out := m.RewriteLine(in); string(out) != string(in) {
		t.Fatalf("空 mapper 改动输出：%s", out)
	}
}
