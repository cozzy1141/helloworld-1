package main

// bridge blobcas — retention mark+sweep 入口（启用认领四件之④）。
//
//	bridge blobcas sweep -mark-file <转录/快照文件> [-mark-file ...] [-json]
//
// 标记面：扫描全部 -mark-file 中的 "$blob":"sha256:..." 引用为可达集；
// 任一文件读不到即报错退出（绝不把读不到当无引用）。Sweep 默认 dry-run
// 只报可回收字节；真删须另开 BRIDGE_BLOB_CAS_SWEEP=on（与写路径开关
// BRIDGE_BLOB_CAS 分离，先 dry-run 一轮真行后才许真删），且空标记集
// 真删被 blobcaswire 硬拒。store root 走 BRIDGE_BLOB_CAS_ROOT。

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"strings"

	"github.com/stickland1101/bridge/internal/blobcaswire"
)

type stringListFlag []string

func (s *stringListFlag) String() string { return strings.Join(*s, ",") }
func (s *stringListFlag) Set(v string) error {
	*s = append(*s, v)
	return nil
}

func cmdBlobCAS(args []string) {
	if len(args) == 0 || args[0] != "sweep" {
		fmt.Fprintln(os.Stderr, "usage: bridge blobcas sweep -mark-file <file> [-mark-file <file>...] [-json]")
		os.Exit(2)
	}
	fs := flag.NewFlagSet("blobcas sweep", flag.ExitOnError)
	var markFiles stringListFlag
	fs.Var(&markFiles, "mark-file", "transcript/snapshot file to scan for $blob references (repeatable, required)")
	jsonOut := fs.Bool("json", false, "JSON output")
	_ = fs.Parse(args[1:])
	if len(markFiles) == 0 {
		fmt.Fprintln(os.Stderr, "blobcas sweep: at least one -mark-file is required (refusing to sweep with an unscanned mark set)")
		os.Exit(2)
	}
	// Sweep 只需要 root + sweep 门；写模式不参与，强制 off 避免误开写路径。
	getenv := func(k string) string {
		if k == blobcaswire.EnvMode {
			return "off"
		}
		return os.Getenv(k)
	}
	w, err := blobcaswire.FromEnv(getenv)
	if err != nil {
		fmt.Fprintf(os.Stderr, "blobcas sweep: %v\n", err)
		os.Exit(1)
	}
	marked, err := blobcaswire.MarkFromFiles(markFiles)
	if err != nil {
		fmt.Fprintf(os.Stderr, "blobcas sweep: %v\n", err)
		os.Exit(1)
	}
	rep, err := w.Sweep(marked)
	if err != nil {
		fmt.Fprintf(os.Stderr, "blobcas sweep: %v\n", err)
		os.Exit(1)
	}
	if *jsonOut {
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
			"dry_run": rep.DryRun, "marked": rep.Marked,
			"removed_bytes": rep.RemovedBytes, "mark_files": len(markFiles),
			"root": w.Root(),
		})
		return
	}
	fmt.Printf("blobcas sweep: dry_run=%t marked=%d removed_bytes=%d mark_files=%d root=%s\n",
		rep.DryRun, rep.Marked, rep.RemovedBytes, len(markFiles), w.Root())
}
