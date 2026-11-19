// Package archive 提供 tar.gz 打包/解包，服务端与客户端共用。
package archive

import (
	"archive/tar"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// SkipDirs 是打包时跳过的目录名。
// 这些目录体积大、可重建，传过去只会拖慢链路。
var SkipDirs = map[string]struct{}{
	"node_modules": {}, ".git": {}, "dist": {}, ".next": {}, ".cache": {},
	"__pycache__": {}, ".venv": {}, "venv": {}, ".mypy_cache": {}, ".pytest_cache": {},
	".turbo": {}, "target": {}, ".gradle": {},
}

// Options 控制打包行为。
type Options struct {
	MaxFileSize int64 // 单文件上限，0 表示不限制
}

// TarGz 把 dir 打包写入 w。
func TarGz(w io.Writer, dir string, opt Options) error {
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)
	err := walk(tw, dir, opt)
	if e := tw.Close(); err == nil {
		err = e
	}
	if e := gz.Close(); err == nil {
		err = e
	}
	return err
}

func walk(tw *tar.Writer, dir string, opt Options) error {
	return filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil || rel == "." {
			return nil
		}
		if _, skip := SkipDirs[info.Name()]; skip {
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		// 软链/设备一律不打包：可能指向宿主敏感路径。
		if info.Mode()&os.ModeSymlink != 0 {
			return nil
		}
		if info.IsDir() {
			return tw.WriteHeader(&tar.Header{
				Typeflag: tar.TypeDir,
				Name:     filepath.ToSlash(rel) + "/",
				Mode:     0o755,
				ModTime:  info.ModTime(),
			})
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		if opt.MaxFileSize > 0 && info.Size() > opt.MaxFileSize {
			return nil
		}
		f, err := os.Open(p)
		if err != nil {
			return nil
		}
		defer f.Close()
		if err := tw.WriteHeader(&tar.Header{
			Typeflag: tar.TypeReg,
			Name:     filepath.ToSlash(rel),
			Mode:     0o644,
			Size:     info.Size(),
			ModTime:  info.ModTime(),
		}); err != nil {
			return err
		}
		_, err = io.Copy(tw, f)
		return err
	})
}

// ExtractTarGz 解压到 dest，返回文件数。
// 所有条目必须落在 dest 内，越界即整包拒绝。
func ExtractTarGz(r io.Reader, dest string) (int, error) {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return 0, err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	count := 0
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return count, err
		}
		name := filepath.Clean(hdr.Name)
		if name == "." || name == "/" {
			continue
		}
		if filepath.IsAbs(name) || strings.HasPrefix(name, "..") ||
			strings.Contains(name, ".."+string(os.PathSeparator)) {
			return count, os.ErrPermission
		}
		target := filepath.Join(dest, name)
		if target != dest && !strings.HasPrefix(target, dest+string(os.PathSeparator)) {
			return count, os.ErrPermission
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return count, err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return count, err
			}
			f, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
			if err != nil {
				return count, err
			}
			if _, err := io.Copy(f, io.LimitReader(tr, 512<<20)); err != nil {
				f.Close()
				return count, err
			}
			f.Close()
			count++
		default:
			continue
		}
	}
	return count, nil
}
