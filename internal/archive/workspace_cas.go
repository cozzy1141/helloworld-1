package archive

// Workspace CAS 增量（流量落地 D，2026-12-24）：manifest have/want。
//
// 一期粒度 = 整文件 hash（复用 WorkspaceManifest 的逐文件 sha256）：
//   - have：远端已有清单（或多 session 清单并集）；
//   - want 路径：本地路径在 have 中缺失或 hash 不同，需要在远端物化；
//   - want blob：want 路径里 have 还没有的唯一内容 hash，才真正需要上线。
// 两者分开计：同内容多路径、或 blob 已在别的路径 have 时，物化路径多于
// 上线 blob，去重收益 = WantFileBytes - WantBlobBytes。
//
// 二期 CDC（content-defined chunking）只预留 Chunker 接口：一期
// WholeFileChunker 把整文件当一个 chunk（hash 即文件 sha256），二期换
// 分块实现后 plan 粒度从文件降到 chunk，have/want 语义不变。
//
// 传输一期仍走既有 tar 通道：TarGzSubset 只打 want 路径。注意子集 tar 里
// 同内容多路径各占一份（接收端尚无 blob 物化器），所以一期实际上线字节
// 是子集 tar.gz 字节（SubsetTarGzBytes 精确计量），WantBlobBytes 是
// blob 物化器落地后的下限。两者都进 shadow 计量，不混报。

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
)

// CASPlan 是一次 have/want 差分结果。所有字节均为未压缩原始字节，
// 压缩后上线字节用 SubsetTarGzBytes / 实际 tar_bytes 计。
type CASPlan struct {
	// Want 是需要在远端物化的路径（缺失或内容变更），按路径排序。
	Want []WorkspaceManifestEntry
	// TransferBlobs 是真正需要上线的唯一 blob（have 没有的 hash），
	// 每条取首个代表路径，按 hash 排序。
	TransferBlobs []WorkspaceManifestEntry
	// Delete 是 have 有、want 没有的路径（仅单 have 清单时计算；
	// HaveSet 并集模式下为空，多 session 不能互相删对方的文件）。
	Delete []string

	WantFiles      int
	WantFileBytes  int64 // want 路径逐份字节和
	WantBlobs      int
	WantBlobBytes  int64 // 唯一上线 blob 字节和
	BlobReusePaths int   // want 路径中 blob 已 have、无需上线的条数
	// DedupSavedBytes = WantFileBytes - WantBlobBytes（复用 + 同内容去重）。
	DedupSavedBytes int64

	UnchangedFiles int
	UnchangedBytes int64
	TotalFiles     int // want 清单总文件数
	TotalBytes     int64
	HaveFiles      int
	HaveBlobs      int
}

// WantPaths 返回 want 路径列表（子集 tar 的输入）。
func (p *CASPlan) WantPaths() []string {
	paths := make([]string, 0, len(p.Want))
	for _, e := range p.Want {
		paths = append(paths, e.LogicalPath)
	}
	return paths
}

// HaveSet 是多份 have 清单的并集：blob 集合 + (path,hash) 集合。
// 多 session 同仓去重靠它：任一 session 推过的 blob 都算 have，
// 任一 session 在同一路径推过相同内容都算该路径已物化。
type HaveSet struct {
	blobs     map[string]int64 // sha256 -> size
	pathHash  map[string]struct{}
	paths     map[string]struct{}
	haveFiles int
}

// NewHaveSet 从零到多份清单建 have 并集；nil 清单跳过，非法清单报错。
func NewHaveSet(manifests ...*WorkspaceManifest) (*HaveSet, error) {
	h := &HaveSet{
		blobs:    map[string]int64{},
		pathHash: map[string]struct{}{},
		paths:    map[string]struct{}{},
	}
	for _, m := range manifests {
		if err := h.Add(m); err != nil {
			return nil, err
		}
	}
	return h, nil
}

// Add 并入一份 have 清单。
func (h *HaveSet) Add(m *WorkspaceManifest) error {
	if m == nil {
		return nil
	}
	if err := m.Validate(); err != nil {
		return fmt.Errorf("archive: have manifest 无效: %w", err)
	}
	for _, e := range m.Manifest {
		h.blobs[e.SHA256] = e.Size
		h.pathHash[e.LogicalPath+"\x00"+e.SHA256] = struct{}{}
		h.paths[e.LogicalPath] = struct{}{}
		h.haveFiles++
	}
	return nil
}

// HasBlob 判断该内容 hash 是否已 have（任一路径、任一 session）。
func (h *HaveSet) HasBlob(sha256Hex string) bool {
	_, ok := h.blobs[sha256Hex]
	return ok
}

// BlobCount 是 have 的唯一 blob 数。
func (h *HaveSet) BlobCount() int { return len(h.blobs) }

// Plan 对 want 清单做 have/want 差分。Delete 不计算（并集语义下
// “别的 session 的文件”不是删除候选），需要删除清单用 PlanCAS。
func (h *HaveSet) Plan(want *WorkspaceManifest) (*CASPlan, error) {
	return h.plan(want, nil)
}

func (h *HaveSet) plan(want *WorkspaceManifest, deleteFrom *WorkspaceManifest) (*CASPlan, error) {
	if want == nil {
		return nil, fmt.Errorf("archive: want manifest 为 nil")
	}
	if err := want.Validate(); err != nil {
		return nil, fmt.Errorf("archive: want manifest 无效: %w", err)
	}
	plan := &CASPlan{
		TotalFiles: len(want.Manifest),
		HaveFiles:  h.haveFiles,
		HaveBlobs:  len(h.blobs),
	}
	transfer := map[string]WorkspaceManifestEntry{}
	wantPaths := make(map[string]struct{}, len(want.Manifest))
	for _, e := range want.Manifest {
		wantPaths[e.LogicalPath] = struct{}{}
		plan.TotalBytes += e.Size
		if _, ok := h.pathHash[e.LogicalPath+"\x00"+e.SHA256]; ok {
			plan.UnchangedFiles++
			plan.UnchangedBytes += e.Size
			continue
		}
		plan.Want = append(plan.Want, e)
		plan.WantFileBytes += e.Size
		if h.HasBlob(e.SHA256) {
			plan.BlobReusePaths++
			continue
		}
		if _, dup := transfer[e.SHA256]; !dup {
			transfer[e.SHA256] = e
		}
	}
	sort.Slice(plan.Want, func(i, j int) bool { return plan.Want[i].LogicalPath < plan.Want[j].LogicalPath })
	for _, e := range transfer {
		plan.TransferBlobs = append(plan.TransferBlobs, e)
		plan.WantBlobBytes += e.Size
	}
	sort.Slice(plan.TransferBlobs, func(i, j int) bool { return plan.TransferBlobs[i].SHA256 < plan.TransferBlobs[j].SHA256 })
	plan.WantFiles = len(plan.Want)
	plan.WantBlobs = len(plan.TransferBlobs)
	plan.DedupSavedBytes = plan.WantFileBytes - plan.WantBlobBytes
	if deleteFrom != nil {
		for _, e := range deleteFrom.Manifest {
			if _, ok := wantPaths[e.LogicalPath]; !ok {
				plan.Delete = append(plan.Delete, e.LogicalPath)
			}
		}
		sort.Strings(plan.Delete)
	}
	return plan, nil
}

// PlanCAS 是单 have 清单差分（含 Delete）。have=nil 表示远端为空/无清单，
// 全部 want；调用方须区分“确知为空”与“have 未知”，未知不得据此增量。
func PlanCAS(have, want *WorkspaceManifest) (*CASPlan, error) {
	hs, err := NewHaveSet(have)
	if err != nil {
		return nil, err
	}
	return hs.plan(want, have)
}

// ChunkRef 是一个内容分块：hash 为 chunk 内容 sha256，Offset/Size 定位
// 它在文件内的字节范围。二期 CDC 用同一结构，plan 按 chunk 做 have/want。
type ChunkRef struct {
	Hash   string
	Offset int64
	Size   int64
}

// Chunker 把文件内容切成可寻址分块。一期 WholeFileChunker 整文件一块；
// 二期 CDC 实现同一接口（滚动 hash 定界），调用方与 have 集合不变。
type Chunker interface {
	Chunk(ctx context.Context, r io.Reader) ([]ChunkRef, error)
}

// WholeFileChunker 是一期分块器：整文件一个 chunk，hash 即文件 sha256，
// 与 WorkspaceManifestEntry.SHA256 同一值域，可直接进 have 集合。
type WholeFileChunker struct{}

func (WholeFileChunker) Chunk(ctx context.Context, r io.Reader) ([]ChunkRef, error) {
	h := sha256.New()
	n, err := io.Copy(h, &ctxReader{ctx: ctx, r: r})
	if err != nil {
		return nil, err
	}
	return []ChunkRef{{Hash: hex.EncodeToString(h.Sum(nil)), Offset: 0, Size: n}}, nil
}

// TarGzSubset 只把 paths 列出的文件打进 tar.gz（增量传输的一期形态）。
// 排除口径与 TarGz 共用 walkWorkspace；want 路径的祖先目录写 dir 头，
// 保证解包后目录结构与全量一致（空目录不在一期范围，与 manifest 口径同）。
// paths 含非法/越界路径、或 want 文件在盘上缺失/被排除时报错点名——
// 静默少传会让远端 manifest 与实际内容脱节，比失败更糟。
func TarGzSubset(w io.Writer, dir string, paths []string, opt Options) error {
	want := make(map[string]struct{}, len(paths))
	for _, p := range paths {
		if err := validateLogicalPath(p); err != nil {
			return fmt.Errorf("archive: 子集路径 %q: %w", p, err)
		}
		want[p] = struct{}{}
	}
	// 祖先目录集合：walk 到目录时只写 want 的祖先。
	ancestors := map[string]struct{}{}
	for p := range want {
		for d := p; ; {
			i := strings.LastIndex(d, "/")
			if i < 0 {
				break
			}
			d = d[:i]
			ancestors[d] = struct{}{}
		}
	}
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)
	seen := make(map[string]struct{}, len(want))
	err := walkWorkspace(dir, opt, func(p, rel string, info os.FileInfo) error {
		if info.IsDir() {
			if _, ok := ancestors[rel]; !ok {
				return nil
			}
			return tw.WriteHeader(&tar.Header{
				Typeflag: tar.TypeDir, Name: rel + "/", Mode: 0o755, ModTime: info.ModTime(),
			})
		}
		if _, ok := want[rel]; !ok {
			return nil
		}
		f, oerr := opt.open(p)
		if oerr != nil {
			return fmt.Errorf("archive: 子集文件 %s 不可读: %w", rel, oerr)
		}
		if werr := tw.WriteHeader(&tar.Header{
			Typeflag: tar.TypeReg, Name: rel,
			Mode: int64(info.Mode().Perm()), Size: info.Size(), ModTime: info.ModTime(),
		}); werr != nil {
			f.Close()
			return werr
		}
		bufp := copyBufPool.Get().(*[]byte)
		_, werr := io.CopyBuffer(writerOnly{tw}, &ctxReader{ctx: opt.context(), r: f}, *bufp)
		copyBufPool.Put(bufp)
		cerr := f.Close()
		if werr != nil {
			return werr
		}
		if cerr != nil {
			return cerr
		}
		seen[rel] = struct{}{}
		return nil
	})
	if err == nil && len(seen) != len(want) {
		var missing []string
		for p := range want {
			if _, ok := seen[p]; !ok {
				missing = append(missing, p)
			}
		}
		sort.Strings(missing)
		err = fmt.Errorf("archive: 子集 want 路径在盘上缺失或被排除: %s", strings.Join(missing, ","))
	}
	if e := tw.Close(); err == nil {
		err = e
	}
	if e := gz.Close(); err == nil {
		err = e
	}
	return err
}

// countingDiscard 只数不留：shadow 精确计量 would-be 子集 tar.gz 字节，
// 不造 spool 文件、不上网，代价是一次本地压缩。
type countingDiscard struct{ n int64 }

func (c *countingDiscard) Write(p []byte) (int, error) {
	c.n += int64(len(p))
	return len(p), nil
}

// SubsetTarGzBytes 返回 TarGzSubset 的精确输出字节数（would-be 上线字节）。
func SubsetTarGzBytes(dir string, paths []string, opt Options) (int64, error) {
	c := &countingDiscard{}
	if err := TarGzSubset(c, dir, paths, opt); err != nil {
		return 0, err
	}
	return c.n, nil
}
