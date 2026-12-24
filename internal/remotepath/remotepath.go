// Package remotepath 在控制面（Linux）上处理执行端路径。
//
// 执行端可能是 Windows：health 自报的 C:\... 不能交给 filepath.IsAbs /
// filepath.Join，否则在 Linux 控制面上会被当成相对路径，或被拼进 "/"，
// 导致 auth/session 推送到错误目录。这里按「路径形状」判断，而不是按
// 控制面自己的 GOOS。
package remotepath

import (
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

// Shape 是路径形态分类（patch-spec-xplatform-paths-fs §4.2）。
// Classify 是纯函数：只看字符串形状，不依赖宿主 filepath.IsAbs，
// Linux/Windows/darwin 上同输入同结果，调用方按目标端 path_style 处置
// （如 Windows 语境下 ShapePosixAbs 是伪绝对、须拒绝作根）。
type Shape int

const (
	ShapeEmpty Shape = iota
	ShapeRelative
	ShapePosixAbs      // /work
	ShapeDriveAbs      // C:\work、C:/work
	ShapeDriveRelative // C:foo、C:（依赖每盘 cwd，拒绝）
	ShapeRootRelative  // \work（依赖当前盘，拒绝）
	ShapeUNC           // \\server\share\dir、//server/share/dir
	ShapeExtended      // \\?\C:\...（仅平台层内部，协议/配置层拒绝）
	ShapeDevice        // \\.\pipe\...（仅命名管道等机制内部，拒绝）
)

func (s Shape) String() string {
	switch s {
	case ShapeEmpty:
		return "empty"
	case ShapeRelative:
		return "relative"
	case ShapePosixAbs:
		return "posix-abs"
	case ShapeDriveAbs:
		return "drive-abs"
	case ShapeDriveRelative:
		return "drive-relative"
	case ShapeRootRelative:
		return "root-relative"
	case ShapeUNC:
		return "unc"
	case ShapeExtended:
		return "extended"
	case ShapeDevice:
		return "device"
	}
	return "unknown"
}

func isDriveLetter(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

// Classify 按形状分类路径字符串，不做任何宿主平台推导。
func Classify(p string) Shape {
	switch {
	case p == "":
		return ShapeEmpty
	case strings.HasPrefix(p, `\\?\`) || strings.HasPrefix(p, `//?/`):
		return ShapeExtended
	case strings.HasPrefix(p, `\\.\`) || strings.HasPrefix(p, `//./`):
		return ShapeDevice
	case strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, `//`):
		return ShapeUNC
	case len(p) >= 2 && p[1] == ':' && isDriveLetter(p[0]):
		if len(p) >= 3 && (p[2] == '\\' || p[2] == '/') {
			return ShapeDriveAbs
		}
		return ShapeDriveRelative
	case p[0] == '\\':
		return ShapeRootRelative
	case p[0] == '/':
		return ShapePosixAbs
	}
	return ShapeRelative
}

// uncHasShare 报告 UNC 路径是否带非空 server 与 share 两段。
func uncHasShare(p string) bool {
	rest := strings.TrimLeft(strings.ReplaceAll(p, "/", `\`), `\`)
	parts := strings.Split(rest, `\`)
	return len(parts) >= 2 && parts[0] != "" && parts[1] != ""
}

// IsWindowsAbs 判断可作根/目录的 Windows 绝对路径：盘符绝对，或带
// server+share 的 UNC。扩展长路径（\\?\）、设备路径（\\.\）、无 share
// 的 \\server、盘符相对与根相对一律 false——它们曾被 \\ 前缀误判为
// 绝对路径，协议/配置层须拒绝（§4.2）。
func IsWindowsAbs(p string) bool {
	switch Classify(p) {
	case ShapeDriveAbs:
		return true
	case ShapeUNC:
		return uncHasShare(p)
	}
	return false
}

// IsAbs 接受宿主平台绝对路径和 Windows 绝对路径。
func IsAbs(p string) bool { return filepath.IsAbs(p) || IsWindowsAbs(p) }

// Clean 清理路径；Windows 形状的路径保持 Windows 分隔符。
func Clean(p string) string {
	if p == "" {
		return ""
	}
	if runtime.GOOS == "windows" {
		return filepath.Clean(p)
	}
	if !IsWindowsAbs(p) {
		return filepath.Clean(p)
	}
	return cleanWindows(p)
}

func cleanWindows(p string) string {
	p = strings.ReplaceAll(p, "/", `\`)
	if len(p) == 3 && p[1] == ':' {
		return p
	}
	unc := strings.HasPrefix(p, `\\`)
	if unc {
		rest := strings.TrimLeft(p, `\`)
		parts := strings.SplitN(rest, `\`, 3)
		if len(parts) < 2 {
			return p
		}
		head := `\\` + parts[0] + `\` + parts[1]
		if len(parts) == 2 || parts[2] == "" {
			return head
		}
		return head + `\` + strings.TrimPrefix(path.Clean("/"+strings.ReplaceAll(parts[2], `\`, "/")), "/")
	}
	// path.Clean 只认 "/"，清完再换回 "\"；盘符作为普通首段保留。
	swapped := strings.ReplaceAll(p, `\`, "/")
	cleaned := path.Clean(swapped)
	if len(cleaned) == 2 && cleaned[1] == ':' {
		cleaned += "/"
	}
	return strings.ReplaceAll(cleaned, "/", `\`)
}

// Join 拼接路径；只要有一个元素是 Windows 绝对路径就按 Windows 形状拼接。
func Join(elem ...string) string {
	if len(elem) == 0 {
		return ""
	}
	win := false
	for _, e := range elem {
		if IsWindowsAbs(e) {
			win = true
			break
		}
	}
	if !win {
		return filepath.Join(elem...)
	}
	return Clean(strings.Join(elem, `\`))
}

// Base 返回路径最后一段（同时认 "/" 和 "\"）。
func Base(p string) string {
	if !IsWindowsAbs(p) && !strings.Contains(p, `\`) {
		return filepath.Base(p)
	}
	p = strings.TrimRight(p, `/\`)
	if p == "" {
		return string(filepath.Separator)
	}
	if i := strings.LastIndexAny(p, `/\`); i >= 0 {
		p = p[i+1:]
	}
	if len(p) == 2 && p[1] == ':' {
		return p + `\`
	}
	return p
}

// RelUnder 返回 p 相对 root 的子路径（Windows 形状大小写不敏感）。
func RelUnder(p, root string) (string, bool) {
	p, root = Clean(p), Clean(root)
	if p == "" || root == "" || p == root {
		return "", false
	}
	win := IsWindowsAbs(p) || IsWindowsAbs(root)
	sep := string(filepath.Separator)
	if win {
		sep = `\`
	}
	prefix := root
	if !strings.HasSuffix(prefix, sep) {
		prefix += sep
	}
	if win {
		if len(p) >= len(prefix) && strings.EqualFold(p[:len(prefix)], prefix) {
			return p[len(prefix):], true
		}
		return "", false
	}
	if strings.HasPrefix(p, prefix) {
		return strings.TrimPrefix(p, prefix), true
	}
	return "", false
}

// Separator 返回该路径形状使用的分隔符（用于形状匹配）。
func Separator(p string) string {
	if IsWindowsAbs(p) {
		return `\`
	}
	return string(filepath.Separator)
}
