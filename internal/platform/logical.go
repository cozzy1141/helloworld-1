package platform

import (
	"fmt"
	"strings"
)

// LogicalPath 是协议/派发层传的逻辑路径：<root>:<rel>，root ∈
// workspace|tmp|home|repo，rel 恒正斜杠分隔。物理路径只在执行端本地
// 按 path_style 渲染（Render），字面量物理路径（/tmp/…、C:\…）进协议
// 字段一律拒绝——任务书系统性 Linux 化的根治点（relay-multi-3 规格 §1.1）。
type LogicalPath struct {
	Root string
	Rel  string
}

// LogicalRoots 是执行端本地声明的各逻辑根物理目录；空 = 未声明，
// Render 拒绝而不是猜默认目录（UNKNOWN≠0）。
type LogicalRoots struct {
	Workspace string
	Temp      string
	Home      string
	Repo      string
}

var logicalRoots = map[string]bool{"workspace": true, "tmp": true, "home": true, "repo": true}

// ParseLogicalPath 解析并校验逻辑路径：未知根、空/`.`/`..` 段、
// 反斜杠、冒号、首尾斜杠全部拒绝（防逃逸与物理路径混入）。
func ParseLogicalPath(s string) (LogicalPath, error) {
	root, rel, ok := strings.Cut(s, ":")
	if !ok || !logicalRoots[root] {
		return LogicalPath{}, fmt.Errorf("platform: logical path %q: root must be workspace|tmp|home|repo", s)
	}
	if rel == "" || strings.HasPrefix(rel, "/") || strings.HasSuffix(rel, "/") {
		return LogicalPath{}, fmt.Errorf("platform: logical path %q: empty or slash-bounded rel", s)
	}
	for _, seg := range strings.Split(rel, "/") {
		if seg == "" || seg == "." || seg == ".." || strings.ContainsAny(seg, "\\:\x00") {
			return LogicalPath{}, fmt.Errorf("platform: logical path %q: bad segment %q", s, seg)
		}
	}
	return LogicalPath{Root: root, Rel: rel}, nil
}

func (p LogicalPath) String() string { return p.Root + ":" + p.Rel }

// GitRel 返回 git 内相对路径，恒正斜杠，与文件系统路径分开。
func (p LogicalPath) GitRel() string { return p.Rel }

func (r LogicalRoots) root(name string) string {
	switch name {
	case "workspace":
		return r.Workspace
	case "tmp":
		return r.Temp
	case "home":
		return r.Home
	case "repo":
		return r.Repo
	}
	return ""
}

var windowsReserved = map[string]bool{
	"CON": true, "PRN": true, "AUX": true, "NUL": true,
	"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true,
	"COM6": true, "COM7": true, "COM8": true, "COM9": true,
	"LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true,
	"LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
}

// Render 按 path_style（posix|windows）把逻辑路径渲染为该端物理路径。
// style 取 manifest 声明而非本机 GOOS：控制面渲染远端路径与执行端自渲染
// 共用同一函数。windows 下保留名（CON 等，含扩展名形态）拒绝。
func (p LogicalPath) Render(roots LogicalRoots, style string) (string, error) {
	base := roots.root(p.Root)
	if base == "" {
		return "", fmt.Errorf("platform: logical root %q not declared on this node", p.Root)
	}
	segs := strings.Split(p.Rel, "/")
	switch style {
	case "posix":
		return strings.TrimSuffix(base, "/") + "/" + strings.Join(segs, "/"), nil
	case "windows":
		for _, seg := range segs {
			name := strings.ToUpper(seg)
			if i := strings.Index(name, "."); i >= 0 {
				name = name[:i]
			}
			if windowsReserved[name] {
				return "", fmt.Errorf("platform: %q is a windows reserved name", seg)
			}
		}
		return strings.TrimSuffix(base, `\`) + `\` + strings.Join(segs, `\`), nil
	default:
		return "", fmt.Errorf("platform: unknown path_style %q", style)
	}
}
