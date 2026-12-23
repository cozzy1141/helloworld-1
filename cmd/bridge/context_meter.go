package main

// bridge context-meter: read-only T0 metering for pi session JSONL.
//
// It reports context segments, real usage-based resend multiple, repeated tool
// result hashes and the compaction conclusion. It never rewrites a transcript
// and never enables T1 (spool/reference) behavior. Samples can optionally be
// written to the same metrics_samples table used by relay wire counters.

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/contextmeter"
)

type repeatFlag []string

func (r *repeatFlag) String() string { return fmt.Sprint([]string(*r)) }
func (r *repeatFlag) Set(v string) error {
	*r = append(*r, v)
	return nil
}

func cmdContextMeter(args []string) {
	fs := flag.NewFlagSet("context-meter", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	var sessions repeatFlag
	fs.Var(&sessions, "session", "pi session JSONL（可重复；也可用位置参数）")
	dbPath := fs.String("db", "", "统一 DB 路径（-write 写入 / -read 读取 metrics_samples）")
	write := fs.Bool("write", false, "把计量样本写入 -db（默认关，只读输出）")
	read := fs.Bool("read", false, "从 -db 读回已存样本（只读，不创建文件）")
	jsonOut := fs.Bool("json", false, "JSONL 输出")
	contextWindow := fs.Int64("context-window", 0, "模型 contextWindow（0=UNKNOWN；来自模型配置）")
	reserveTokens := fs.Int64("reserve-tokens", 0, "compaction reserveTokens（0=UNKNOWN；来自 settings）")
	keepRecent := fs.Int64("keep-recent-tokens", 0, "compaction keepRecentTokens（0=未声明）")
	shadowThreshold := fs.Int64("shadow-threshold-tokens", 0, "T1 影子上限估算阈值（0=关；只估算，不 spool/不截断）")
	sinceMS := fs.Int64("since-ms", 0, "读回时只取 observed_at >= 该毫秒时间（0=全部）")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return
		}
		os.Exit(2)
	}
	sessions = append(sessions, fs.Args()...)

	if *read {
		if *dbPath == "" {
			fmt.Fprintln(os.Stderr, "bridge context-meter: -read 需要 -db")
			os.Exit(2)
		}
		if rc := readContextMetrics(*dbPath, *sinceMS, *jsonOut); rc != 0 {
			os.Exit(rc)
		}
		return
	}
	if len(sessions) == 0 {
		fmt.Fprintln(os.Stderr, "bridge context-meter: 需要至少一个 -session 或位置参数")
		os.Exit(2)
	}
	if *write && *dbPath == "" {
		fmt.Fprintln(os.Stderr, "bridge context-meter: -write 需要 -db")
		os.Exit(2)
	}

	opts := contextmeter.Options{
		Enabled: true, ContextWindow: *contextWindow, ReserveTokens: *reserveTokens,
		KeepRecentTokens: *keepRecent, ShadowThresholdTokens: *shadowThreshold,
	}
	reports := make([]contextmeter.Report, 0, len(sessions))
	for _, path := range sessions {
		f, err := os.Open(path)
		if err != nil {
			fmt.Fprintf(os.Stderr, "bridge context-meter: %v\n", err)
			os.Exit(1)
		}
		rep, err := contextmeter.Measure(f, opts)
		f.Close()
		if err != nil {
			fmt.Fprintf(os.Stderr, "bridge context-meter: %s: %v\n", path, err)
			os.Exit(1)
		}
		reports = append(reports, rep)
	}

	if *write {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		store, err := bridgedb.Open(ctx, bridgedb.Options{Path: *dbPath, Role: "db-cli"})
		if err != nil {
			fmt.Fprintf(os.Stderr, "bridge context-meter: %v\n", err)
			os.Exit(1)
		}
		defer store.Close()
		now := time.Now().UnixMilli()
		for _, rep := range reports {
			if err := store.ReplaceContextMetrics(ctx, now, toContextMetrics(rep.Metrics(now))); err != nil {
				fmt.Fprintf(os.Stderr, "bridge context-meter: write: %v\n", err)
				os.Exit(1)
			}
		}
	}

	for _, rep := range reports {
		if *jsonOut {
			enc := json.NewEncoder(os.Stdout)
			if err := enc.Encode(rep); err != nil {
				fmt.Fprintf(os.Stderr, "bridge context-meter: %v\n", err)
				os.Exit(1)
			}
		} else {
			printContextReport(os.Stdout, rep)
		}
	}
}

func toContextMetrics(in []contextmeter.Metric) []bridgedb.ContextMetric {
	out := make([]bridgedb.ContextMetric, 0, len(in))
	for _, m := range in {
		out = append(out, bridgedb.ContextMetric{
			Subject: m.Subject, Metric: m.Metric, Value: m.Value, Unit: m.Unit, Labels: m.Labels,
		})
	}
	return out
}

func readContextMetrics(dbPath string, sinceMS int64, jsonOut bool) int {
	if _, err := os.Stat(dbPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			fmt.Printf("db: %s (missing: empty state, nothing created)\n", dbPath)
			return 0
		}
		fmt.Fprintf(os.Stderr, "bridge context-meter: %v\n", err)
		return 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	store, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, Role: "db-cli", ReadOnly: true, NoRegister: true})
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge context-meter: %v\n", err)
		return 1
	}
	defer store.Close()
	rows, err := store.ContextMetrics(ctx, sinceMS)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge context-meter: %v\n", err)
		return 1
	}
	if jsonOut {
		enc := json.NewEncoder(os.Stdout)
		for _, m := range rows {
			if err := enc.Encode(m); err != nil {
				fmt.Fprintf(os.Stderr, "bridge context-meter: %v\n", err)
				return 1
			}
		}
		return 0
	}
	fmt.Printf("db: %s rows=%d since=%d\n", dbPath, len(rows), sinceMS)
	for _, m := range rows {
		labels := make([]string, 0, len(m.Labels))
		for k := range m.Labels {
			labels = append(labels, k)
		}
		sort.Strings(labels)
		fmt.Printf("%s %s=%g%s", m.Subject, m.Metric, m.Value, unitSuffix(m.Unit))
		for _, k := range labels {
			fmt.Printf(" %s=%s", k, m.Labels[k])
		}
		fmt.Println()
	}
	return 0
}

func unitSuffix(unit string) string {
	if unit == "" {
		return ""
	}
	return " " + unit
}

func printContextReport(w io.Writer, rep contextmeter.Report) {
	fmt.Fprintf(w, "session=%s model=%s lines=%d messages=%d requests=%d bytes=%d\n",
		orUnknown(rep.SessionID), orUnknown(rep.Model), rep.Lines, rep.Messages, rep.Requests, rep.TotalBytes)
	for _, s := range rep.Segments {
		state := "known"
		if !s.Known {
			state = "UNKNOWN"
		}
		fmt.Fprintf(w, "  segment %-20s bytes=%-10d blocks=%-5d tokens~=%-8d %s\n",
			s.Name, s.Bytes, s.Blocks, s.TokensEstimate, state)
	}
	fmt.Fprintf(w, "prompt requests=%d usage=%d sum=%d final=%d max=%d resend=%.3fx vs_max=%.3fx\n",
		rep.Prompt.Requests, rep.Prompt.UsageRequests, rep.Prompt.PromptTokensSum,
		rep.Prompt.FinalPromptTokens, rep.Prompt.MaxPromptTokens, rep.Prompt.ResendMultiple,
		rep.Prompt.ResendMultipleVsMax)
	fmt.Fprintf(w, "tool_results=%d unique=%d duplicate_occurrences=%d duplicate_bytes=%d duplicate_share=%.3f prefix_pairs=%d prefix_bytes=%d\n",
		rep.Repeat.ToolResults, rep.Repeat.UniqueToolResults, rep.Repeat.DuplicateOccurrences,
		rep.Repeat.DuplicateBytes, rep.Repeat.DuplicateShareOfTool, rep.Repeat.ConsecutivePrefixPairs,
		rep.Repeat.ConsecutivePrefixBytes)
	fmt.Fprintf(w, "compaction=%s trigger=%d events=%d max_prompt=%d distance=%d evidence=%q\n",
		rep.Compaction.Conclusion, rep.Compaction.TriggerTokens, len(rep.Compaction.Events),
		rep.Compaction.MaxPromptTokens, rep.Compaction.DistanceToTrigger, rep.Compaction.Evidence)
	if rep.Shadow.Enabled {
		fmt.Fprintf(w, "shadow threshold=%d qualifying=%d baseline_bytes=%d saved_bytes_upper=%d saved_tokens_upper=%d resend_before=%.3fx resend_after_upper=%.3fx\n",
			rep.Shadow.ThresholdTokens, rep.Shadow.QualifyingToolResults, rep.Shadow.BaselineResentBytes,
			rep.Shadow.SavedBytesUpper, rep.Shadow.SavedTokensUpper, rep.Shadow.ResendMultipleBefore,
			rep.Shadow.ResendMultipleAfterUpper)
	}
	for _, note := range rep.Notes {
		fmt.Fprintf(w, "note: %s\n", note)
	}
}

func orUnknown(s string) string {
	if s == "" {
		return "unknown"
	}
	return s
}
