package platform

import "testing"

// 场景表（冻结，relay-multi-3-platform）：
// Given 协议只传逻辑路径 workspace:bridge/src、tmp:trace/out
// When 按 posix / windows path_style 渲染
// Then 得到该端物理路径（分隔符随端），git 相对路径恒为正斜杠
// 反例：字面量 /tmp/x、C:\x、\\unc、../逃逸、空段、未知根、windows 保留名一律拒绝
// 边界：根物理路径未声明（空）拒绝渲染，不猜默认目录

func TestParseLogicalPath(t *testing.T) {
	ok := []string{"workspace:bridge/src", "tmp:trace-1/out.log", "home:.config/bridge", "repo:internal/platform"}
	for _, s := range ok {
		p, err := ParseLogicalPath(s)
		if err != nil {
			t.Errorf("ParseLogicalPath(%q) err=%v", s, err)
			continue
		}
		if p.String() != s {
			t.Errorf("roundtrip %q -> %q", s, p.String())
		}
	}
	bad := []string{"", "/tmp/x", `C:\work\x`, `\\host\share`, "bridge/src", "etc:passwd",
		"workspace:", "workspace:/abs", "workspace:../escape", "workspace:a/../b",
		"workspace:a//b", "workspace:a/./b", `workspace:a\b`, "workspace:a:b", "workspace:a/"}
	for _, s := range bad {
		if _, err := ParseLogicalPath(s); err == nil {
			t.Errorf("ParseLogicalPath(%q) want error", s)
		}
	}
}

func TestLogicalPathRender(t *testing.T) {
	roots := LogicalRoots{Workspace: "/work", Temp: "/tmp", Home: "/home/u", Repo: "/work/bridge"}
	p, _ := ParseLogicalPath("workspace:bridge/src")
	got, err := p.Render(roots, "posix")
	if err != nil || got != "/work/bridge/src" {
		t.Errorf("posix render=%q err=%v", got, err)
	}
	if p.GitRel() != "bridge/src" {
		t.Errorf("GitRel=%q", p.GitRel())
	}
	winRoots := LogicalRoots{Workspace: `C:\work\`, Temp: `C:\Users\u\AppData\Local\Temp`}
	got, err = p.Render(winRoots, "windows")
	if err != nil || got != `C:\work\bridge\src` {
		t.Errorf("windows render=%q err=%v", got, err)
	}
	tmp, _ := ParseLogicalPath("tmp:trace/out")
	if got, err = tmp.Render(roots, "posix"); err != nil || got != "/tmp/trace/out" {
		t.Errorf("tmp render=%q err=%v", got, err)
	}
	// 未声明根 / 未知 style / windows 保留名：拒绝，不猜
	if _, err = p.Render(LogicalRoots{}, "posix"); err == nil {
		t.Error("empty root want error")
	}
	if _, err = p.Render(roots, "plan9"); err == nil {
		t.Error("unknown style want error")
	}
	con, _ := ParseLogicalPath("workspace:CON/out")
	if _, err = con.Render(winRoots, "windows"); err == nil {
		t.Error("windows reserved name want error")
	}
	if _, err = con.Render(roots, "posix"); err != nil {
		t.Errorf("posix CON should render: %v", err)
	}
}
