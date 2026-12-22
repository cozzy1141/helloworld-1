package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/stickland1101/bridge/internal/branchcleanup"
)

// cmdBranch implements the merge branch toolchain:
//
//	bridge branch cleanup  -dir DIR -source BRANCH [-merged-into REF]
//	                        [-remote origin] [-keep PATTERNS] [-json]
//	bridge branch precheck -dir DIR -source BRANCH[,BRANCH...]
//	                        [-remote origin] [-record PATH] [-json]
//
// cleanup never force-pushes and never deletes protected refs. precheck is the
// read-only pre-dispatch gate: a source branch absent from the remote blocks
// the merge lane and is recorded. Exit codes for cleanup: 0 deleted/verified
// absent, 2 refused (protected/not merged), 4 delete denied fail-closed by
// broker policy (reportable pending cleanup), 1 hard failure. precheck: 0 all
// sources exist, 3 blocked (do not dispatch), 1 ls-remote/record failure.
func cmdBranch(args []string) {
	os.Exit(branchMain(args, os.Stdout, os.Stderr))
}

func branchMain(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		branchUsage(stderr)
		return 2
	}
	switch args[0] {
	case "cleanup":
		return branchCleanupMain(args[1:], stdout, stderr)
	case "precheck":
		return branchPrecheckMain(args[1:], stdout, stderr)
	case "classify":
		return branchClassifyMain(args[1:], os.Stdin, stdout, stderr)
	case "sla":
		return branchSLAMain(args[1:], os.Stdin, stdout, stderr)
	default:
		branchUsage(stderr)
		return 2
	}
}

func branchCleanupMain(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("branch cleanup", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("dir", ".", "git checkout directory")
	remote := fs.String("remote", branchcleanup.DefaultRemote, "git remote name")
	source := fs.String("source", "", "source branch to delete after merge (name or refs/heads/...)")
	mergedInto := fs.String("merged-into", branchcleanup.DefaultIntegrationRef, "integration ref that must contain the source branch")
	keep := fs.String("keep", "", "extra protected branch names/globs, comma-separated")
	jsonOut := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "unexpected arguments: %s\n", strings.Join(fs.Args(), " "))
		branchUsage(stderr)
		return 2
	}
	if strings.TrimSpace(*source) == "" {
		fmt.Fprintln(stderr, "branch cleanup requires -source BRANCH")
		branchUsage(stderr)
		return 2
	}
	var keepPatterns []string
	if strings.TrimSpace(*keep) != "" {
		for _, p := range strings.Split(*keep, ",") {
			if p = strings.TrimSpace(p); p != "" {
				keepPatterns = append(keepPatterns, p)
			}
		}
	}

	res, err := branchcleanup.Cleanup(context.Background(), branchcleanup.Options{
		Dir: *dir, Remote: *remote, SourceBranch: *source,
		IntegrationRef: *mergedInto, KeepPatterns: keepPatterns,
	})
	if err != nil {
		if res.Status == "" {
			res.Status = branchcleanup.StatusError
		}
		if *jsonOut {
			type errorResult struct {
				branchcleanup.Result
				Error string `json:"error"`
			}
			writeJSON(stdout, errorResult{Result: res, Error: err.Error()})
		} else {
			fmt.Fprintf(stderr, "bridge branch cleanup: %v\n", err)
			if res.ReportMarker != "" {
				fmt.Fprintf(stderr, "report_marker: %s\n", res.ReportMarker)
			}
			if res.ReportAction != "" {
				fmt.Fprintf(stderr, "report_action: %s\n", res.ReportAction)
			}
			if res.DeleteOutput != "" {
				fmt.Fprintf(stderr, "delete_output: %s\n", res.DeleteOutput)
			}
		}
		if res.Status != "" && res.ExitCode() != 0 {
			return res.ExitCode()
		}
		return branchcleanup.ExitError
	}
	if *jsonOut {
		writeJSON(stdout, res)
	} else {
		printBranchCleanup(stdout, res)
	}
	return res.ExitCode()
}

func branchPrecheckMain(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("branch precheck", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("dir", ".", "git checkout directory")
	remote := fs.String("remote", branchcleanup.DefaultRemote, "git remote name")
	var sources csvFlag
	fs.Var(&sources, "source", "source branch to verify (repeatable, comma-separated; refs/heads/... accepted)")
	record := fs.String("record", "", "append blocked/error entries to this JSONL ledger")
	dispatchID := fs.String("dispatch-id", "", "dispatch id written to the accounting record")
	laneID := fs.String("lane-id", "", "lane id written to the accounting record")
	jsonOut := fs.Bool("json", false, "output JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "unexpected arguments: %s\n", strings.Join(fs.Args(), " "))
		branchUsage(stderr)
		return 2
	}
	if len(sources) == 0 {
		fmt.Fprintln(stderr, "branch precheck requires -source BRANCH")
		branchUsage(stderr)
		return 2
	}
	res, err := branchcleanup.Precheck(context.Background(), branchcleanup.PrecheckOptions{
		Dir: *dir, Remote: *remote, SourceBranches: []string(sources),
	})
	if err != nil {
		if *jsonOut {
			writeJSON(stdout, map[string]any{"ok": false, "status": branchcleanup.StatusPrecheckError, "error": err.Error()})
		} else {
			fmt.Fprintf(stderr, "bridge branch precheck: %v\n", err)
		}
		return branchcleanup.ExitError
	}
	res.RecordPath = strings.TrimSpace(*record)
	if rerr := branchcleanup.RecordPrecheck(res.RecordPath, branchcleanup.RecordsFor(res, *dispatchID, *laneID)); rerr != nil {
		if *jsonOut {
			writeJSON(stdout, map[string]any{"ok": false, "status": branchcleanup.StatusPrecheckError, "precheck": res, "error": rerr.Error()})
		} else {
			fmt.Fprintf(stderr, "bridge branch precheck: %v\n", rerr)
		}
		return branchcleanup.ExitError
	}
	if *jsonOut {
		writeJSON(stdout, res)
	} else {
		printBranchPrecheck(stdout, res)
	}
	return res.ExitCode()
}

func printBranchPrecheck(w io.Writer, res branchcleanup.PrecheckResult) {
	fmt.Fprintf(w, "status: %s\n", res.Status)
	fmt.Fprintf(w, "remote: %s\n", res.Remote)
	fmt.Fprintf(w, "dispatchable: %v\n", res.Dispatchable)
	for _, src := range res.Sources {
		fmt.Fprintf(w, "source_ref: %s exists=%v status=%s", src.SourceRef, src.Exists, src.Status)
		if src.Head != "" {
			fmt.Fprintf(w, " head=%s", src.Head)
		}
		fmt.Fprintln(w)
		if src.Output != "" {
			fmt.Fprintf(w, "  output: %s\n", src.Output)
		}
	}
	for _, ref := range res.Blocked {
		fmt.Fprintf(w, "blocked: %s\n", ref)
	}
	if res.RecordPath != "" {
		fmt.Fprintf(w, "record: %s\n", res.RecordPath)
	}
}

func printBranchCleanup(w io.Writer, res branchcleanup.Result) {
	fmt.Fprintf(w, "status: %s\n", res.Status)
	fmt.Fprintf(w, "remote: %s\n", res.Remote)
	fmt.Fprintf(w, "source_ref: %s\n", res.SourceRef)
	if res.IntegrationRef != "" {
		fmt.Fprintf(w, "integration_ref: %s\n", res.IntegrationRef)
	}
	fmt.Fprintf(w, "deleted: %v\n", res.Deleted)
	fmt.Fprintf(w, "verified_absent: %v\n", res.VerifiedAbsent)
	if res.IntegrationTip != "" {
		fmt.Fprintf(w, "integration_tip: %s\n", res.IntegrationTip)
	}
	if res.PreDeleteTip != "" {
		fmt.Fprintf(w, "pre_delete_tip: %s\n", res.PreDeleteTip)
	}
	if res.PostDeleteTip != "" {
		fmt.Fprintf(w, "post_delete_tip: %s\n", res.PostDeleteTip)
	}
	if res.DenialCode != "" {
		fmt.Fprintf(w, "denial_code: %s\n", res.DenialCode)
	}
	if res.ReportMarker != "" {
		fmt.Fprintf(w, "report_marker: %s\n", res.ReportMarker)
	}
	if res.ReportAction != "" {
		fmt.Fprintf(w, "report_action: %s\n", res.ReportAction)
	}
	if res.DeleteOutput != "" {
		fmt.Fprintf(w, "delete_output: %s\n", res.DeleteOutput)
	}
}

func branchUsage(w io.Writer) {
	fmt.Fprint(w, `用法: bridge branch <cleanup|precheck|classify|sla> [flags]

precheck（派发 merge lane 前，只读 ls-remote 核源支是否存在）:
  bridge branch precheck -dir DIR -source BRANCH[,BRANCH...]
                        [-remote origin] [-record PATH] [-dispatch-id ID]
                        [-lane-id ID] [-json]
  源支不存在时不派 merge lane，并把 blocked 记录追加到 -record JSONL；
  远端缺失时会只读核本地 ref：本地存在则判定为 unpushed（记录 local_head），
  本地也不存在则为 missing；两种都拒绝派发。
  ls-remote 失败按 error（不是 missing）处理，绝不猜测。
  退出码: 0 全部存在可派发；3 被拦（不得派发）；1 ls-remote/记账失败。

cleanup（合入后删源分支并复核）：
  1. 保护分支（main/master/beta/backup*/*-backup*/live* 及 -keep）永不删除；
  2. ls-remote 预检源分支，已不存在则视为已清理；
  3. ls-remote 读取目标分支实时 tip，必要时 fetch 缺失对象，
     merge-base --is-ancestor 要求源分支已合入该实时 tip（不信任陈旧本地 ref）；
  4. git push <remote> --delete <refs/heads/...>（绝不 force）；
  5. 删除后 ls-remote 复核不存在；失败/仍存在必须显式上报。

flags:
  -dir DIR             git checkout 目录（默认 .）
  -remote NAME         git remote（默认 origin）
  -source BRANCH       合入后要删除的源分支（必填，可写 refs/heads/...）
  -merged-into REF     合入目标（默认 refs/heads/beta，可写 beta / origin/beta）
  -keep PATTERNS       额外保护分支（逗号分隔的名字/glob）
  -json                输出 JSON

退出码:
  0  已删除或本来就不存在，ls-remote 复核通过
  2  拒绝（受保护分支 / 未合入 / 参数错误）
  4  删除被 capability 拒绝（delete-denied/protected-ref/403）：
     分支保留，按 report_marker 写报告并 lane_notify，交控制面清理
  1  硬失败（删除失败、ls-remote 复核仍存在或无法执行）：
     立即 lane_notify blocked，不得标记 done

classify（纯命名判定，不碰 git/不删除；shadow-only）:
  bridge branch classify [-repo REPO] [-json] [BRANCH...]
  无参数时从 stdin 逐行读取分支名。格式 type/slug-YYYYMMDD[-rN]；
  fix/feat/cleanup/docs 为闭集，data 仅 okx、train-candidate 仅 system；
  investigate/report/audit/probe 已废除；merge/integrate 为 legacy（deprecated）；
  main/beta/crawl*/backup* 单独识别为 protected。
  退出码: 0 全部 canonical/protected；3 存在 invalid 或 legacy；2 参数错误。

sla（基于 branch_events 事件时间的 SLA 判定；shadow-only，绝不删分支）:
  bridge branch sla -branch BRANCH [-events FILE|-] [-repo REPO] [-head SHA]
                    [-now RFC3339] [-record] [-db PATH] [-json]
  -events 为 JSONL，每行 {"branch":"...","kind":"create|merged|docs-filed|delete|recreate",
  "at":"RFC3339","source":"...","head":"...","repo":"..."}。
  阈值: pending >2h warn / >6h P0；merged 或 docs-filed 后 >2h 未删 overdue；
  在飞 >24h zombie-candidate；缺事件/缺时间戳为 UNKNOWN（不是 0、不是 PASS）；
  同名 recreate（或 delete 后 create）重新起算，不继承旧支龄。
  -record 只追加到 shadow 表 branch_events / branch_sla_metrics。
  退出码: 0 ok/pending，10 warn，11 P0，12 overdue，13 zombie-candidate，
          14 UNKNOWN，1 IO/DB 失败，2 参数错误。
`)
}
