package main

// bridge sched close-zombies —— 通过 codeg 官方 HTTP API 收口 PLAN DB 僵尸会话。
//
// 默认 dry-run（只判定、写审计、不改状态）。apply 是两段开关（仿
// disk-retention apply-ack）：必须同时带 -apply 与显式 ack
// （-apply-ack keeper-reviewed-zombie-dryrun 或 env
// BRIDGE_ZOMBIE_CLOSE_APPLY_ACK 同值），才调用
// POST /api/update_conversation_status 把满足“停长 + 双快照转录不增长 + 无活连接”
// 的 in_progress 会话置为 cancelled。ack 缺失/未知值一律降级 dry-run
// fail-closed（rc=0，审计 apply_gate=blocked-*），调度接线误改也不会误杀。
// 回滚 = 去掉 ack / disable timer。禁止直接改 SQLite。
// 调度接线：deploy/systemd/bridge-zombieclose.{service,timer} 与
// deploy/cron/bridge-zombieclose.cron（二选一，活跃行均 dry-run）。
// 每次运行（含构造 codeg 客户端失败）追加一行审计 run 记录
// （ts/mode/apply_gate/candidates/closed/skipped+reasons/rc）到
// <state-dir>/zombie-closeout.jsonl，BRIDGE_ZOMBIE_CLOSE_AUDIT_PATH
// 可覆盖（-audit-path 优先）。

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/sched"
)

const zombieAuditMaxBytes = 16 << 20

// zombieApplyAck 是 apply 的显式确认值（仿 disk-retention apply_gate.ack）。
// 它不是秘密：作用是让启用 apply 成为一次可审计的显式动作，
// 而不是调度行里多一个 -apply 就悄悄生效。
const zombieApplyAck = "keeper-reviewed-zombie-dryrun"
const zombieApplyAckEnv = "BRIDGE_ZOMBIE_CLOSE_APPLY_ACK"
const zombieAuditPathEnv = "BRIDGE_ZOMBIE_CLOSE_AUDIT_PATH"

func cmdSchedZombieClose(args []string) {
	code := runZombieClose(args, os.Stdout, os.Stderr, time.Now())
	if code != 0 {
		os.Exit(code)
	}
}

// runZombieClose 是可单测的入口（不直接 os.Exit）。
func runZombieClose(args []string, stdout, stderr io.Writer, now time.Time) int {
	fs := flag.NewFlagSet("sched close-zombies", flag.ContinueOnError)
	fs.SetOutput(stderr)
	apply := fs.Bool("apply", false, "请求 apply：真正调用 codeg API 把僵尸会话置为 cancelled（须同时带 ack，否则降级 dry-run）")
	applyAck := fs.String("apply-ack", "", "apply 显式确认（或 env BRIDGE_ZOMBIE_CLOSE_APPLY_ACK）；缺失/不符时降级 dry-run fail-closed")
	stalledMinAge := fs.Duration("stalled-min-age", sched.DefaultZombieStalledMinAge, "会话 updated_at 与转录 mtime 都超过该时长才判僵尸（不低于 1h）")
	allowShort := fs.Bool("allow-short-thresholds", false, "测试用：允许 stalled-min-age 低于 1h")
	sampleWindow := fs.Duration("sample-window", sched.DefaultZombieSampleWindow, "两次转录快照间隔（不低于 1s）")
	allowShortWindow := fs.Bool("allow-short-window", false, "测试用：允许 sample-window 低于 1s")
	transcriptsDir := fs.String("transcripts-dir", "", "codeg acp-transcripts 根（默认 CODEG_ACP_TRANSCRIPTS 或 ~/.local/share/codeg/acp-transcripts）")
	auditPath := fs.String("audit-path", "", "审计 JSONL 路径（默认 BRIDGE_ZOMBIE_CLOSE_AUDIT_PATH 或 <state-dir>/zombie-closeout.jsonl）")
	maxClose := fs.Int("max-close", sched.DefaultZombieMaxClose, "单次最多收口会话数；0=不限")
	jsonOut := fs.Bool("json", false, "输出机器可读 JSON 报告")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "sched close-zombies: 多余参数: %s\n", strings.Join(fs.Args(), " "))
		return 2
	}
	if *stalledMinAge <= 0 {
		fmt.Fprintf(stderr, "sched close-zombies: stalled-min-age 必须 > 0\n")
		return 2
	}
	if *stalledMinAge < sched.MinZombieStalledAge && !*allowShort {
		fmt.Fprintf(stderr, "sched close-zombies: stalled-min-age %s 低于安全下限，已提升到 %s\n", *stalledMinAge, sched.MinZombieStalledAge)
		*stalledMinAge = sched.MinZombieStalledAge
	}
	if *sampleWindow <= 0 {
		fmt.Fprintf(stderr, "sched close-zombies: sample-window 必须 > 0\n")
		return 2
	}
	if *sampleWindow < sched.MinZombieSampleWindow && !*allowShortWindow {
		fmt.Fprintf(stderr, "sched close-zombies: sample-window %s 低于安全下限，已提升到 %s\n", *sampleWindow, sched.MinZombieSampleWindow)
		*sampleWindow = sched.MinZombieSampleWindow
	}
	if *maxClose < 0 {
		fmt.Fprintf(stderr, "sched close-zombies: max-close 不能为负（0=不限）\n")
		return 2
	}

	// 两段开关判定：-apply 与 ack 缺一不可；ack 来源 flag 优先于 env，
	// flag 给了错值不回退 env（fail-closed，不猜意图）。
	ack := strings.TrimSpace(*applyAck)
	if ack == "" {
		ack = strings.TrimSpace(os.Getenv(zombieApplyAckEnv))
	}
	mode, applyGate, effectiveApply := "dry-run", "not-requested", false
	switch {
	case !*apply:
		// ack 在场也不 apply：两段开关缺一不可。
	case ack == "":
		applyGate = "blocked-missing-ack"
	case ack != zombieApplyAck:
		applyGate = "blocked-ack-mismatch"
	default:
		mode, applyGate, effectiveApply = "apply", "passed", true
	}

	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		fmt.Fprintf(stderr, "sched close-zombies: 取 home 失败: %v\n", err)
		return 1
	}
	trRoot := strings.TrimSpace(*transcriptsDir)
	if trRoot == "" {
		trRoot = strings.TrimSpace(os.Getenv("CODEG_ACP_TRANSCRIPTS"))
	}
	if trRoot == "" {
		trRoot = filepath.Join(home, ".local", "share", "codeg", "acp-transcripts")
	}
	stateDir := strings.TrimSpace(os.Getenv("BRIDGE_STATE_DIR"))
	if stateDir == "" {
		stateDir = filepath.Join(home, ".local", "state", "bridge")
	}
	audit := strings.TrimSpace(*auditPath)
	if audit == "" {
		audit = strings.TrimSpace(os.Getenv(zombieAuditPathEnv))
	}
	if audit == "" {
		audit = filepath.Join(stateDir, "zombie-closeout.jsonl")
	}

	api, err := sched.NewCodegAPI(home)
	if err != nil {
		fmt.Fprintf(stderr, "sched close-zombies: 构造 codeg API 客户端失败: %v\n", err)
		rep := sched.ZombieCloseReport{
			Event: "zombie-close", TS: now.UTC().Format(time.RFC3339),
			DryRun: !effectiveApply, Warnings: []string{err.Error()},
		}
		fillZombieRunRecord(&rep, mode, applyGate, 1)
		if aerr := writeZombieAudit(audit, rep); aerr != nil {
			fmt.Fprintf(stderr, "  warning: write audit %s: %v\n", audit, aerr)
		}
		return 1
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	rep, cerr := sched.CloseZombieSessions(ctx, sched.ZombieCloseConfig{
		API:             api,
		TranscriptsRoot: trRoot,
		StalledMinAge:   *stalledMinAge,
		SampleWindow:    *sampleWindow,
		MaxClose:        *maxClose,
		DryRun:          !effectiveApply,
		Now:             now,
	})
	rep.Event = "zombie-close"
	rep.TS = now.UTC().Format(time.RFC3339)
	if cerr != nil {
		rep.Warnings = append(rep.Warnings, cerr.Error())
	}

	rc := 0
	if cerr != nil {
		rc = 1
	}
	fillZombieRunRecord(&rep, mode, applyGate, rc)
	// 无论成功失败都先落审计，失败也不改变退出码语义。
	auditErr := writeZombieAudit(audit, rep)
	if auditErr != nil {
		rep.Warnings = append(rep.Warnings, "write audit "+audit+": "+auditErr.Error())
	}
	if *jsonOut {
		if raw, merr := json.Marshal(rep); merr == nil {
			fmt.Fprintln(stdout, string(raw))
		}
	} else {
		fmt.Fprintf(stdout, "zombie-close: candidates=%d closed=%d would_close=%d verified=%d dry_run=%v skipped_live=%d skipped_growing=%d skipped_recent=%d skipped_missing_transcript=%d skipped_limit=%d\n",
			rep.Candidates, rep.Closed, rep.WouldClose, rep.Verified, rep.DryRun,
			rep.SkippedLiveConnection, rep.SkippedGrowing, rep.SkippedRecent, rep.SkippedMissingFile, rep.SkippedLimit)
		for _, a := range rep.Actions {
			suffix := ""
			if a.GitBranch != "" {
				suffix += " branch=" + a.GitBranch
			}
			if a.TranscriptPath != "" {
				suffix += fmt.Sprintf(" transcript_bytes=%d", a.TranscriptBytes)
			}
			fmt.Fprintf(stdout, "  %s conversation=%d status=%s->%s age=%ds agent=%s%s reason=%s\n",
				a.Result, a.ConversationID, a.StatusBefore, a.StatusAfter, a.AgeS, a.AgentType, suffix, a.Reason)
		}
	}
	if cerr != nil {
		fmt.Fprintf(stderr, "sched close-zombies: %v\n", cerr)
	}
	for _, w := range rep.Warnings {
		fmt.Fprintf(stderr, "  warning: %s\n", w)
	}
	if cerr != nil || auditErr != nil {
		return 1
	}
	return rc
}

// fillZombieRunRecord 填充审计 run 记录字段：mode/apply_gate/rc 与
// skipped 总数/原因分布。skipped_reasons 按 action result 计数
// （skipped_* 与 error），无跳过时为空对象而非缺失，方便审计消费端
// 区分"没跳过"与"旧版本没写"（UNKNOWN≠0）。
func fillZombieRunRecord(rep *sched.ZombieCloseReport, mode, applyGate string, rc int) {
	rep.Mode = mode
	rep.ApplyGate = applyGate
	rep.RC = rc
	rep.Skipped = rep.SkippedLiveConnection + rep.SkippedGrowing +
		rep.SkippedRecent + rep.SkippedMissingFile +
		rep.SkippedNotInProgress + rep.SkippedLimit
	rep.SkippedReasons = map[string]int{}
	for _, a := range rep.Actions {
		if strings.HasPrefix(a.Result, "skipped_") || a.Result == "error" {
			rep.SkippedReasons[a.Result]++
		}
	}
}

func writeZombieAudit(path string, rep sched.ZombieCloseReport) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	raw, err := json.Marshal(rep)
	if err != nil {
		return err
	}
	return appendRotatingLog(path, zombieAuditMaxBytes, raw)
}
