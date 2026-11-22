package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/stickland1101/bridge/internal/tasklog"
)

// cmdTasks 读取 trace 级任务历史（bridge exec / acp-remote 写入）。
//
//	bridge tasks list  [-limit 20] [-json] [-tasks PATH]
//	bridge tasks show  <trace>     [-json] [-tasks PATH]
func cmdTasks(args []string) {
	fs := flag.NewFlagSet("tasks", flag.ExitOnError)
	path := fs.String("tasks", tasklog.DefaultPath(), "任务历史 JSONL（off 表示无）")
	limit := fs.Int("limit", 20, "list 最多显示多少条（<=0 不限）")
	jsonOut := fs.Bool("json", false, "输出 JSON")
	// 允许 flags 出现在子命令前后（tasks list -limit 2 与 tasks -limit 2 list）。
	flagArgs, rest := splitFlags(args, "json")
	fs.Parse(flagArgs)
	sub := "list"
	if len(rest) > 0 {
		sub = rest[0]
		rest = rest[1:]
	}
	tlPath := *path
	if tlPath == "off" || tlPath == "0" {
		fmt.Fprintln(os.Stderr, "任务历史已关闭（-tasks off）")
		return
	}
	switch sub {
	case "list":
		recs, err := tasklog.Read(tlPath, *limit)
		if err != nil {
			fmt.Fprintf(os.Stderr, "bridge tasks: %v\n", err)
			os.Exit(1)
		}
		if *jsonOut {
			writeJSON(os.Stdout, recs)
			return
		}
		writeTasks(os.Stdout, recs)
	case "show":
		if len(rest) == 0 {
			fmt.Fprintln(os.Stderr, "用法: bridge tasks show <trace> [-json]")
			os.Exit(2)
		}
		recs, err := tasklog.Read(tlPath, 0)
		if err != nil {
			fmt.Fprintf(os.Stderr, "bridge tasks: %v\n", err)
			os.Exit(1)
		}
		rec, ok := findTask(recs, rest[0])
		if !ok {
			fmt.Fprintf(os.Stderr, "没有 trace=%s 的任务记录\n", rest[0])
			os.Exit(1)
		}
		if *jsonOut {
			writeJSON(os.Stdout, rec)
			return
		}
		writeTaskDetail(os.Stdout, rec)
	default:
		fmt.Fprintln(os.Stderr, "用法: bridge tasks list|show <trace> [-limit N] [-json] [-tasks PATH]")
		os.Exit(2)
	}
}

func writeJSON(w io.Writer, v any) {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}

// writeTasks 打印任务列表。只输出已知字段，不打印完整 argv/环境变量。
func writeTasks(w io.Writer, recs []tasklog.Record) {
	if len(recs) == 0 {
		fmt.Fprintln(w, "暂无任务记录")
		return
	}
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "STARTED\tTRACE\tKIND\tMODE\tBACKEND\tCODE\tDUR\tPID\tPEAK_MB\tTARGET\tERROR")
	for _, r := range recs {
		target := r.Argv0
		if target == "" {
			target = r.Adapter
		}
		errText := r.ErrorCode
		if errText == "" && r.Error != "" {
			errText = trimTaskText(r.Error, 40)
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n",
			fmtTaskTime(r.StartedAt), r.Trace, r.Kind, r.Mode, r.Backend,
			optExit(r), optDur(r.DurMS), optInt(r.RemotePID),
			optInt64(r.PeakRSSMB), target, errText)
	}
	_ = tw.Flush()
}

func writeTaskDetail(w io.Writer, r tasklog.Record) {
	rows := [][2]string{
		{"trace", r.Trace}, {"kind", r.Kind}, {"phase", r.Phase},
		{"agent", r.Agent}, {"mode", r.Mode}, {"backend", r.Backend},
		{"reason", r.Reason}, {"cwd", r.Cwd}, {"argv0/adapter", firstNonEmptyStr(r.Argv0, r.Adapter)},
		{"est_mb", optInt64(r.EstMB)}, {"lease_remaining_s", optInt64(r.LeaseRemainingS)},
		{"queued_ms", optInt64(r.QueuedMS)}, {"started_at", fmtTaskTime(r.StartedAt)},
		{"ended_at", fmtTaskTime(r.EndedAt)}, {"dur_ms", optInt64(r.DurMS)},
		{"exit_code", optInt(r.ExitCode)}, {"error_code", r.ErrorCode},
		{"error", r.Error}, {"stderr_tail", r.StderrTail}, {"remote_pid", optInt(r.RemotePID)},
		{"peak_rss_mb", optInt64(r.PeakRSSMB)}, {"fallback_from", r.FallbackFrom},
	}
	for _, row := range rows {
		if strings.TrimSpace(row[1]) == "" || row[1] == "-" {
			continue
		}
		fmt.Fprintf(w, "%-18s %s\n", row[0], row[1])
	}
}

func findTask(recs []tasklog.Record, trace string) (tasklog.Record, bool) {
	for _, r := range recs {
		if r.Trace == trace {
			return r, true
		}
	}
	return tasklog.Record{}, false
}

func fmtTaskTime(ms int64) string {
	if ms <= 0 {
		return "-"
	}
	return time.UnixMilli(ms).Format("01-02 15:04:05")
}

func optExit(r tasklog.Record) string {
	if r.Phase == "end" || r.EndedAt > 0 || r.DurMS > 0 {
		return fmt.Sprint(r.ExitCode)
	}
	return "-"
}

func optInt(v int) string {
	if v == 0 {
		return "-"
	}
	return fmt.Sprint(v)
}

func optInt64(v int64) string {
	if v == 0 {
		return "-"
	}
	return fmt.Sprint(v)
}

func optDur(ms int64) string {
	if ms <= 0 {
		return "-"
	}
	return fmt.Sprintf("%dms", ms)
}

func trimTaskText(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
