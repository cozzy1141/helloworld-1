// Package archive 的 workspace manifest：记录待同步工作区的逐文件摘要，
// 用于判断“远端非空但内容与本地不一致”，而不是只看目录是否存在。
//
// 与 tar.go 的 TarGz 共用同一套排除口径（SkipDirs + 根 .gitignore + 软链跳过
// + MaxFileSize），因此 manifest 描述的就是一次 TarGz 实际会传的文件集合。
// 两者若分开维护产生漂移，manifest 相符但 tar 内容不同，会静默跳过同步。
package archive

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
)

// UnreadableFileError 表示工作区里有一个文件能 stat 到、却读不出内容。
//
// 背景（HIB-WAKE-FIX / 2026-12-02 唤醒预同步）：/tmp/certbot-log-7iih62sf
// 权限是 0600、属主不是 acp-remote，打包/清单构建时 os.Open 返回 EACCES。
// 旧实现把这类错误 fail-open 静默跳过，manifest 与 tar 各自“跳过”后仍算
// 一致，唤醒路径于是反复重建清单、换后端重试，最后只剩一个 420s 超时，
// 日志里没有路径也没有原因。这里保留 fail-open 的**其它**读错误语义，但把
// EACCES/EPERM 变成带绝对路径的显式错误：唤醒路径拿到后立即失败并上报
// workspace_unreadable，不再把一个不可读的无关文件拖成静默长重试。
type UnreadableFileError struct {
	Path string
	Err  error
}

func (e *UnreadableFileError) Error() string {
	if e == nil {
		return "archive: unreadable file"
	}
	return fmt.Sprintf("archive: 工作区文件不可读: %s: %v", e.Path, e.Err)
}

func (e *UnreadableFileError) Unwrap() error { return e.Err }

// IsUnreadableFile 判断错误链里是否有 UnreadableFileError。
func IsUnreadableFile(err error) bool {
	var ue *UnreadableFileError
	return errors.As(err, &ue)
}

// unreadablePerm 只把权限类错误升级为显式失败；EIO 等瞬时错误仍 fail-open，
// 与 TarGz 的既有语义一致。
func unreadablePerm(path string, err error) error {
	if err != nil && errors.Is(err, os.ErrPermission) {
		return &UnreadableFileError{Path: path, Err: err}
	}
	return nil
}

// WorkspaceManifestFile 是随工作区放在根目录的 manifest 文件名。
// 计算摘要时永远排除该文件自身，避免“manifest 因包含自身而变化”的死循环。
const WorkspaceManifestFile = ".bridge-workspace-manifest.json"

// workspaceManifestDomain 混进整体 hash，给后续格式升级留出版本位。
const workspaceManifestDomain = "bridge-workspace-manifest-v1\n"

// WorkspaceManifestEntry 是一个逻辑文件（仓库相对路径，永不绝对）。
type WorkspaceManifestEntry struct {
	LogicalPath string `json:"logicalPath"`
	SHA256      string `json:"sha256"`
	Size        int64  `json:"size"`
}

// WorkspaceManifest 是工作区清单。Hash 是 entries 的规范化整体摘要，
// 用于一次比较快速判断整棵树是否一致；entries 本身用于定位差异。
type WorkspaceManifest struct {
	Manifest []WorkspaceManifestEntry `json:"manifest"`
	Hash     string                   `json:"hash"`
}

// BuildWorkspaceManifest 按 TarGz 的口径扫描 dir，生成清单。
//
// 与 TarGz 一样对单文件读失败取 fail-open（跳过该文件），保证清单与
// 实际可打包的内容一致；根目录不可用时才返回错误。
func BuildWorkspaceManifest(dir string, opt Options) (*WorkspaceManifest, error) {
	fi, err := os.Stat(dir)
	if err != nil {
		return nil, fmt.Errorf("archive: 扫描工作区 %s: %w", dir, err)
	}
	if !fi.IsDir() {
		return nil, fmt.Errorf("archive: 工作区不是目录: %s", dir)
	}
	gi := LoadGitignore(dir)
	entries := make([]WorkspaceManifestEntry, 0, 256)
	walkErr := filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil || rel == "." {
			return nil
		}
		rel = filepath.ToSlash(rel)
		if rel == WorkspaceManifestFile {
			return nil
		}
		if _, skip := SkipDirs[info.Name()]; skip {
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if gi != nil && gi.Match(rel, info.IsDir()) {
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil
		}
		if opt.MaxFileSize > 0 && info.Size() > opt.MaxFileSize {
			return nil
		}
		sum, err := hashFileSHA256With(p, opt.open)
		if err != nil {
			if ue := unreadablePerm(p, err); ue != nil {
				return ue
			}
			return nil
		}
		entries = append(entries, WorkspaceManifestEntry{
			LogicalPath: rel, SHA256: sum, Size: info.Size(),
		})
		return nil
	})
	if walkErr != nil {
		return nil, walkErr
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].LogicalPath < entries[j].LogicalPath
	})
	m := &WorkspaceManifest{Manifest: entries}
	h, err := m.ComputeHash()
	if err != nil {
		return nil, err
	}
	m.Hash = h
	return m, nil
}

// ComputeHash 对排序后的 entries 求规范化整体摘要。
// 用 json.Marshal（字段顺序固定）而不是依赖 map 遍历，保证跨进程稳定。
func (m *WorkspaceManifest) ComputeHash() (string, error) {
	if m == nil {
		return "", fmt.Errorf("archive: nil workspace manifest")
	}
	raw, err := json.Marshal(m.Manifest)
	if err != nil {
		return "", fmt.Errorf("archive: 序列化 workspace manifest: %w", err)
	}
	s := sha256.New()
	_, _ = io.WriteString(s, workspaceManifestDomain)
	_, _ = s.Write(raw)
	return hex.EncodeToString(s.Sum(nil)), nil
}

// Validate 校验路径、摘要、大小、重复项，以及（存在时）整体 hash 自洽。
func (m *WorkspaceManifest) Validate() error {
	if m == nil {
		return fmt.Errorf("archive: nil workspace manifest")
	}
	seen := make(map[string]struct{}, len(m.Manifest))
	for i, e := range m.Manifest {
		if err := validateLogicalPath(e.LogicalPath); err != nil {
			return fmt.Errorf("archive: manifest 第 %d 项: %w", i, err)
		}
		if len(e.SHA256) != 64 || strings.ToLower(e.SHA256) != e.SHA256 {
			return fmt.Errorf("archive: manifest 第 %d 项 (%s): 非法 sha256", i, e.LogicalPath)
		}
		if _, err := hex.DecodeString(e.SHA256); err != nil {
			return fmt.Errorf("archive: manifest 第 %d 项 (%s): 非法 sha256", i, e.LogicalPath)
		}
		if e.Size < 0 {
			return fmt.Errorf("archive: manifest 第 %d 项 (%s): 负数大小", i, e.LogicalPath)
		}
		if _, dup := seen[e.LogicalPath]; dup {
			return fmt.Errorf("archive: manifest 重复逻辑路径 %q", e.LogicalPath)
		}
		seen[e.LogicalPath] = struct{}{}
	}
	if m.Hash != "" {
		want, err := m.ComputeHash()
		if err != nil {
			return err
		}
		if !strings.EqualFold(m.Hash, want) {
			return fmt.Errorf("archive: manifest 整体 hash 与 entries 不一致")
		}
	}
	return nil
}

// ParseWorkspaceManifest 解析并校验远端读回的 manifest。
func ParseWorkspaceManifest(raw []byte) (*WorkspaceManifest, error) {
	var m WorkspaceManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("archive: 解析 workspace manifest: %w", err)
	}
	if err := m.Validate(); err != nil {
		return nil, err
	}
	return &m, nil
}

// validateLogicalPath 只接受规范的仓库相对路径：斜杠分隔、无前导 /、
// 无 ..、无 ./ 前缀、无反斜杠，且不许把 manifest 自身写进清单。
func validateLogicalPath(p string) error {
	if p == "" {
		return fmt.Errorf("空 logicalPath")
	}
	if strings.ContainsRune(p, '\\') {
		return fmt.Errorf("logicalPath 含反斜杠: %q", p)
	}
	if path.IsAbs(p) {
		return fmt.Errorf("logicalPath 不能是绝对路径: %q", p)
	}
	if p != path.Clean(p) {
		return fmt.Errorf("logicalPath 未规范化: %q", p)
	}
	if p == ".." || strings.HasPrefix(p, "../") {
		return fmt.Errorf("logicalPath 越界: %q", p)
	}
	if p == WorkspaceManifestFile {
		return fmt.Errorf("logicalPath 不能是 manifest 自身: %q", p)
	}
	return nil
}

func hashFileSHA256(p string) (string, error) {
	return hashFileSHA256With(p, os.Open)
}

func hashFileSHA256With(p string, open func(string) (*os.File, error)) (string, error) {
	f, err := open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
