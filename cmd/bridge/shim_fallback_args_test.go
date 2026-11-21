package main

import "testing"

// 回落本地用的原始 argv：agentwrap 在透明模式下会改写 argv 里的 MCP，
// 所以必须在自己的 env 里带一份原文，shim 侧只负责解读。
func TestParseArgvJSON(t *testing.T) {
	got := parseArgvJSON(`["--output-format","stream-json","-p","hi"]`)
	if len(got) != 4 || got[0] != "--output-format" || got[3] != "hi" {
		t.Fatalf("解析结果不对: %#v", got)
	}
	if got := parseArgvJSON("not json"); got != nil {
		t.Fatalf("坏输入应返回 nil，得到 %#v", got)
	}
	if got := parseArgvJSON(""); got != nil {
		t.Fatalf("空串应返回 nil，得到 %#v", got)
	}
	// 空数组视为"没给"：调用方会继续用当前 argv。
	if got := parseArgvJSON("[]"); len(got) != 0 {
		t.Fatalf("空数组应返回空，得到 %#v", got)
	}
}
