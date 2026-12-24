package remotepath

import "testing"

// F1（patch-spec-xplatform-paths-fs §4.2/§10）：路径形态分类是纯函数，
// 不依赖宿主 filepath.IsAbs，双平台同结果。扩展长路径/设备路径/无 share
// 的 UNC 不得被当作可用的 Windows 绝对根（协议/配置层拒绝）。
func TestClassifyShapes(t *testing.T) {
	cases := []struct {
		p    string
		want Shape
	}{
		{`/work/bridge`, ShapePosixAbs},
		{`C:\work`, ShapeDriveAbs},
		{`c:/work`, ShapeDriveAbs},
		{`C:foo`, ShapeDriveRelative},
		{`C:`, ShapeDriveRelative},
		{`\work`, ShapeRootRelative},
		{`\\server\share\dir`, ShapeUNC},
		{`//server/share/dir`, ShapeUNC},
		{`\\server`, ShapeUNC},
		{`\\?\C:\work\x`, ShapeExtended},
		{`\\?\UNC\server\share\x`, ShapeExtended},
		{`\\.\pipe\bridge`, ShapeDevice},
		{`relative\x`, ShapeRelative},
		{`~/x`, ShapeRelative},
		{``, ShapeEmpty},
	}
	for _, c := range cases {
		if got := Classify(c.p); got != c.want {
			t.Errorf("Classify(%q)=%v want %v", c.p, got, c.want)
		}
	}
}

func TestIsWindowsAbsRejectsNonRootShapes(t *testing.T) {
	for _, p := range []string{`\\?\C:\work`, `\\.\pipe\x`, `\\server`, `\\server\`, `C:foo`, `\work`} {
		if IsWindowsAbs(p) {
			t.Errorf("IsWindowsAbs(%q)=true, want false", p)
		}
	}
	for _, p := range []string{`C:\work`, `\\server\share`, `\\server\share\dir`} {
		if !IsWindowsAbs(p) {
			t.Errorf("IsWindowsAbs(%q)=false, want true", p)
		}
	}
}
