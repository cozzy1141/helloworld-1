package archive

// 工作区构成诊断（BRIDGE-PUSH-FD-LEAK-20261223）：
// 580MB 的 tar.gz 不能靠猜。推送前用与 tar/manifest 完全相同的排除口径
// 走一遍元数据，按顶层条目和最大单文件汇总，写进日志/决策日志。
// 这样下一次事故能直接看到「大头是谁」，而不是只看到一个总数。

import (
	"os"
	"sort"
	"strconv"
	"strings"
)

// compositionTopN 是日志里保留的顶层条目/最大文件数。
const compositionTopN = 8

// CompositionEntry 是一个顶层条目或单文件的体积汇总。
type CompositionEntry struct {
	Path  string `json:"path"`
	Bytes int64  `json:"bytes"`
	Files int    `json:"files"`
}

// WorkspaceComposition 是一次工作区构成扫描的结果。
type WorkspaceComposition struct {
	TotalBytes int64              `json:"totalBytes"`
	Files      int                `json:"files"`
	Top        []CompositionEntry `json:"top"`     // 顶层条目，按字节降序
	Largest    []CompositionEntry `json:"largest"` // 最大单文件，按字节降序
}

// BuildWorkspaceComposition 按同步口径扫描 dir，只读元数据，不读文件内容。
func BuildWorkspaceComposition(dir string, opt Options) (*WorkspaceComposition, error) {
	top := make(map[string]*CompositionEntry)
	var files []CompositionEntry
	c := &WorkspaceComposition{}
	err := walkWorkspace(dir, opt, func(_ string, rel string, info os.FileInfo) error {
		if info.IsDir() || rel == WorkspaceManifestFile {
			return nil
		}
		key := rel
		if i := strings.IndexByte(rel, '/'); i >= 0 {
			key = rel[:i]
		}
		e := top[key]
		if e == nil {
			e = &CompositionEntry{Path: key}
			top[key] = e
		}
		e.Bytes += info.Size()
		e.Files++
		c.TotalBytes += info.Size()
		c.Files++
		files = append(files, CompositionEntry{Path: rel, Bytes: info.Size(), Files: 1})
		return nil
	})
	if err != nil {
		return nil, err
	}
	for _, e := range top {
		c.Top = append(c.Top, *e)
	}
	sortEntries(c.Top)
	sortEntries(files)
	if len(files) > compositionTopN {
		files = files[:compositionTopN]
	}
	c.Largest = files
	if len(c.Top) > compositionTopN {
		c.Top = c.Top[:compositionTopN]
	}
	return c, nil
}

func sortEntries(es []CompositionEntry) {
	sort.Slice(es, func(i, j int) bool {
		if es[i].Bytes != es[j].Bytes {
			return es[i].Bytes > es[j].Bytes
		}
		return es[i].Path < es[j].Path
	})
}

// FormatComposition 把构成压成一行日志（不含内容，只有路径/字节/文件数）。
func FormatComposition(c *WorkspaceComposition) string {
	if c == nil {
		return "total=0 files=0"
	}
	var b strings.Builder
	b.WriteString("total=")
	b.WriteString(strconv.FormatInt(c.TotalBytes, 10))
	b.WriteString(" files=")
	b.WriteString(strconv.Itoa(c.Files))
	b.WriteString(" top=[")
	for i, e := range c.Top {
		if i > 0 {
			b.WriteString(", ")
		}
		b.WriteString(e.Path)
		b.WriteString("=")
		b.WriteString(strconv.FormatInt(e.Bytes, 10))
	}
	b.WriteString("] largest=[")
	for i, e := range c.Largest {
		if i > 0 {
			b.WriteString(", ")
		}
		b.WriteString(e.Path)
		b.WriteString("=")
		b.WriteString(strconv.FormatInt(e.Bytes, 10))
	}
	b.WriteString("]")
	return b.String()
}
