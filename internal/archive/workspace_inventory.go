package archive

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"sort"
)

// WorkspaceInventory 是一次打包口径的文件清单摘要：只描述“会被 TarGz 传的
// 常规文件”，不含内容 hash。它与 WorkspaceManifest 共用 walkWorkspaceEntries，
// 因此排除规则不会漂移；区别只是记录 path+size+mtime，而不是逐文件读内容。
type WorkspaceInventory struct {
	Entries         []WorkspaceInventoryEntry
	EntryCount      int
	TotalBytes      int64
	EntryListSHA256 string
	TopEntries      []WorkspaceInventoryEntry
	RootDev         uint64
	RootDevKnown    bool
}

// WorkspaceInventoryEntry 是一个逻辑文件（仓库相对路径，永不绝对）。
type WorkspaceInventoryEntry struct {
	LogicalPath     string `json:"path"`
	Size            int64  `json:"size"`
	ModTimeUnixNano int64  `json:"mtime_unix_nano"`
}

// workspaceInventoryDomain 给 entry_list_sha256 留格式版本位。
const workspaceInventoryDomain = "bridge-workspace-inventory-v1\n"

// workspaceInventoryTopN 是 top_entries 的条数：只用于人工判断“谁把包撑大”，
// 不参与任何一致性判定。
const workspaceInventoryTopN = 10

// BuildWorkspaceInventory 按 TarGz/manifest 的同一排除口径扫描 dir。
// entry_list_sha256 是排序后 “path\0size\0mtime_ns\n” 清单的 sha256；
// 它不含文件内容，因此比 WorkspaceManifest 的逐文件 hash 便宜得多。
func BuildWorkspaceInventory(dir string, opt Options) (*WorkspaceInventory, error) {
	inv := &WorkspaceInventory{}
	err := walkWorkspaceEntries(dir, opt, func(_ string, rel string, info os.FileInfo) error {
		inv.Entries = append(inv.Entries, WorkspaceInventoryEntry{
			LogicalPath:     rel,
			Size:            info.Size(),
			ModTimeUnixNano: info.ModTime().UnixNano(),
		})
		inv.TotalBytes += info.Size()
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Slice(inv.Entries, func(i, j int) bool {
		return inv.Entries[i].LogicalPath < inv.Entries[j].LogicalPath
	})
	inv.EntryCount = len(inv.Entries)
	h := sha256.New()
	_, _ = io.WriteString(h, workspaceInventoryDomain)
	for _, e := range inv.Entries {
		_, _ = fmt.Fprintf(h, "%s\x00%d\x00%d\n", e.LogicalPath, e.Size, e.ModTimeUnixNano)
	}
	inv.EntryListSHA256 = hex.EncodeToString(h.Sum(nil))

	inv.TopEntries = append(inv.TopEntries, inv.Entries...)
	sort.Slice(inv.TopEntries, func(i, j int) bool {
		if inv.TopEntries[i].Size != inv.TopEntries[j].Size {
			return inv.TopEntries[i].Size > inv.TopEntries[j].Size
		}
		return inv.TopEntries[i].LogicalPath < inv.TopEntries[j].LogicalPath
	})
	if len(inv.TopEntries) > workspaceInventoryTopN {
		inv.TopEntries = inv.TopEntries[:workspaceInventoryTopN]
	}
	if fi, statErr := os.Stat(dir); statErr == nil {
		inv.RootDev, inv.RootDevKnown = workspaceDeviceID(fi)
	}
	return inv, nil
}
