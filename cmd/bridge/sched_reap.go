package main

// bridge sched reap —— 回收 codeg 已断连但仍在跑的 adapter/CLI/shim。
//
// 设计：核心判定在 internal/sched/reap.go；这里只做参数/策略/日志/单例调度。
// 默认是单次执行，供 cron 每分钟调用；-watch 供用户级常驻服务使用。

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/stickland1101/bridge/internal/sched"
)

type reapLogLine struct {
	TS    string `json:"ts"`
	Event string `json:"event"`
	sched.ReapReport
}

func cmdSchedReap(args []string) {
	// 先手工扫出 -config，再按策略值定义其余 flag 的默认值。
	cfgPath := sched.DefaultPath()
	explicitCfg := false
	for i := 0; i < len(args); i++ {
		switch {
		case args[i] == "-config" || args[i] == "--config":
			if i+1 < len(args) {
				cfgPath = args[i+1]
				explicitCfg = true
				i++
			}
		case strings.HasPrefix(args[i], "-config="):
			cfgPath = strings.TrimPrefix(args[i], "-config=")
			explicitCfg = true
		case strings.HasPrefix(args[i], "--config="):
			cfgPath = strings.TrimPrefix(args[i], "--config=")
			explicitCfg = true
		}
	}
	// 显式指定的策略文件不存在时必须拒绝：LoadPolicy 把“文件不存在”当成
	// 默认策略，而默认 reap 是 enabled+enforce，一个路径打错就可能按默认
	// 阈值杀进程。只有“没显式指定、走默认路径”时才允许缺省。
	if explicitCfg {
		if _, err := os.Stat(cfgPath); err != nil {
			fmt.Fprintf(os.Stderr, "sched reap: 显式策略文件 %s 不可用：%v（拒绝执行回收）\n", cfgPath, err)
			os.Exit(1)
		}
	}
	policy, perr := sched.LoadPolicy(cfgPath)
	if perr != nil {
		// 回收是破坏性操作：策略读坏时绝不能退回“默认开启、默认 enforce”，
		// 否则一个坏 JSON 就可能让 cron 按默认阈值杀进程。宁可本次不清理。
		fmt.Fprintf(os.Stderr, "sched reap: 读取策略 %s 失败：%v（拒绝使用默认策略执行回收）\n", cfgPath, perr)
		os.Exit(1)
	}

	fs := flag.NewFlagSet("sched reap", flag.ExitOnError)
	_ = fs.String("config", cfgPath, "sched.json 路径")
	cgroup := fs.String("cgroup", "", "codeg cgroup（默认取 sched.json local.cgroup）")
	dryRun := fs.Bool("dry-run", policy.Reap.DryRun, "只记录要杀谁，不真的发信号")
	enforce := fs.Bool("enforce", false, "覆盖 sched.json 的 dry_run，强制实际清理")
	minAge := fs.Duration("min-age", time.Duration(policy.Reap.MinAgeS)*time.Second, "残留判定阈值（不允许低于 300s）")
	allowShort := fs.Bool("allow-short-min-age", false, "测试用：允许 <300s 阈值")
	keepNewest := fs.Int("keep-newest", reapIntOr(policy.Reap.KeepNewest, 1), "始终保留最新创建的 N 个 adapter")
	scope := fs.String("scope", policy.Reap.Scope, "清理范围：wrapper（adapter/CLI/shim/mcp）或 tree（连带工具子进程）")
	bootstrap := fs.Bool("bootstrap-orphans", false, "一次性清理“从未观察到活跃”的历史孤儿；务必先 -dry-run")
	noSigkill := fs.Bool("no-sigkill", false, "只发 SIGTERM，不做 SIGKILL 兜底")
	grace := fs.Duration("grace", time.Duration(policy.Reap.GraceS)*time.Second, "SIGTERM 后等待多久再考虑 SIGKILL")
	maxKills := fs.Int("max-kills", policy.Reap.MaxKills, "单次最多处理的进程数；<0 表示不限")
	noDisconnectZombies := fs.Bool("no-disconnect-zombies", false, "不清理 adapter 已死但 codeg 线程仍在的僵尸连接")
	zombieMinAge := fs.Duration("zombie-min-age", time.Duration(policy.Reap.ZombieMinAgeS)*time.Second, "僵尸 acp-conn 的判定阈值（不低于 60s）")
	noDisconnectQueued := fs.Bool("no-disconnect-queued", false, "不断开“adapter 空转（agent 已退出）”的排队超时连接")
	queuedMinAge := fs.Duration("queued-min-age", time.Duration(policy.Reap.QueuedTimeoutS)*time.Second, "排队超时连接的判定阈值（不低于 120s）")
	remoteQueuedMinAge := fs.Duration("remote-queued-min-age", time.Duration(policy.Reap.RemoteQueuedTimeoutS)*time.Second, "远端连接 adapter IO 静默的判定阈值（不低于 300s）")
	statePath := fs.String("state", "", "状态文件（默认 ~/.local/state/bridge/reap-state.json）")
	logPath := fs.String("log", envOr("BRIDGE_REAP_LOG", sched.DefaultReapLogPath()), "审计日志路径")
	logMax := fs.Int64("log-max-bytes", 5<<20, "日志超过多少字节后轮转为 .1；0 关闭")
	disabledFile := fs.String("disabled-file", sched.DefaultReapDisabledPath(), "开关文件；存在即不执行")
	quiet := fs.Bool("quiet", false, "不打印 stdout 摘要")
	jsonOut := fs.Bool("json", false, "stdout 输出 JSON")
	watch := fs.Bool("watch", false, "常驻循环（默认单次；cron 用单次）")
	interval := fs.Duration("interval", envDuration("BRIDGE_REAP_INTERVAL", time.Minute), "watch 模式间隔")
	fs.Parse(args)

	if *enforce {
		*dryRun = false
	}
	if *minAge < 300*time.Second && !*allowShort {
		fmt.Fprintf(os.Stderr, "sched reap: min-age %s 低于安全下限，已提升到 300s\n", minAge.String())
		*minAge = 300 * time.Second
	}
	if *zombieMinAge <= 0 {
		*zombieMinAge = time.Duration(policy.Reap.ZombieMinAgeS) * time.Second
	}
	if *zombieMinAge < 60*time.Second && !*allowShort {
		fmt.Fprintf(os.Stderr, "sched reap: zombie-min-age %s 低于安全下限，已提升到 60s\n", zombieMinAge.String())
		*zombieMinAge = 60 * time.Second
	}
	if *queuedMinAge <= 0 {
		*queuedMinAge = time.Duration(policy.Reap.QueuedTimeoutS) * time.Second
	}
	if *queuedMinAge < 120*time.Second && !*allowShort {
		fmt.Fprintf(os.Stderr, "sched reap: queued-min-age %s 低于安全下限，已提升到 120s\n", queuedMinAge.String())
		*queuedMinAge = 120 * time.Second
	}
	if *remoteQueuedMinAge <= 0 {
		*remoteQueuedMinAge = time.Duration(policy.Reap.RemoteQueuedTimeoutS) * time.Second
	}
	if *remoteQueuedMinAge < 300*time.Second && !*allowShort {
		fmt.Fprintf(os.Stderr, "sched reap: remote-queued-min-age %s 低于安全下限，已提升到 300s\n", remoteQueuedMinAge.String())
		*remoteQueuedMinAge = 300 * time.Second
	}
	if *scope != sched.ReapScopeTree {
		*scope = sched.ReapScopeWrapper
	}
	if *cgroup == "" {
		*cgroup = policy.Local.CgroupPath
	}
	if *cgroup == "" {
		*cgroup = sched.DefaultReapCgroup
	}
	if *statePath == "" {
		*statePath = sched.DefaultReapStatePath()
	}
	if *interval <= 0 {
		*interval = time.Minute
	}

	if _, err := os.Stat(*disabledFile); err == nil {
		logReapEvent(*logPath, *logMax, "disabled", sched.ReapReport{})
		if !*quiet {
			fmt.Fprintf(os.Stderr, "sched reap: 已禁用（存在 %s）\n", *disabledFile)
		}
		return
	}
	if policy.Reap.Enabled != nil && !*policy.Reap.Enabled {
		logReapEvent(*logPath, *logMax, "disabled", sched.ReapReport{})
		if !*quiet {
			fmt.Fprintln(os.Stderr, "sched reap: 已禁用（sched.json reap.enabled=false）")
		}
		return
	}

	reserve := policy.Local.MemReserveMB
	if reserve <= 0 {
		reserve = 300
	}
	sigkill := !*noSigkill && reapBoolOr(policy.Reap.Sigkill, true)
	disconnectZombies := !*noDisconnectZombies && reapBoolOr(policy.Reap.DisconnectZombies, true)
	disconnectQueued := !*noDisconnectQueued && reapBoolOr(policy.Reap.DisconnectQueued, true)
	leasePIDs := loadLeaseAdapterPIDs()

	cfg := sched.ReapConfig{
		CgroupPath:          *cgroup,
		MinAge:              *minAge,
		KeepNewest:          *keepNewest,
		Scope:               *scope,
		DryRun:              *dryRun,
		BootstrapOrphans:    *bootstrap,
		Grace:               *grace,
		Sigkill:             sigkill,
		MaxKills:            *maxKills,
		StatePath:           *statePath,
		LeaseAdapterPIDs:    leasePIDs,
		DisconnectZombies:   disconnectZombies,
		ZombieMinAge:        *zombieMinAge,
		DisconnectQueued:    disconnectQueued,
		QueuedTimeout:       *queuedMinAge,
		RemoteQueuedTimeout: *remoteQueuedMinAge,
	}

	runOnce := func() error {
		before := sched.SnapshotLocal(*cgroup)
		rep, err := sched.ReapCodegAdapters(cfg)
		after := sched.SnapshotLocal(*cgroup)
		rep.HeadroomBeforeMB = before.HeadroomMB(reserve)
		rep.HeadroomAfterMB = after.HeadroomMB(reserve)
		rep.AdapterBefore = before.AdapterCount
		rep.AdapterAfter = after.AdapterCount
		rep.CLIBefore = before.CLICount
		rep.CLIAfter = after.CLICount
		if err != nil {
			rep.Error = err.Error()
			logReapEvent(*logPath, *logMax, "error", rep)
			return err
		}
		logReapEvent(*logPath, *logMax, "reap", rep)
		if !*quiet {
			if *jsonOut {
				printReapJSON(rep)
			} else {
				fmt.Printf("sched reap: codeg=%d groups=%d active=%d eligible=%d killed=%d sigkilled=%d skipped=%d zombies=%d queued=%d disconnected=%d headroom=%dMB->%dMB adapters=%d->%d dry_run=%v\n",
					rep.CodegPID, rep.Groups, rep.Active, rep.Eligible, rep.Killed, rep.Sigkilled, rep.Skipped,
					rep.Zombies, rep.Queued, rep.Disconnected,
					rep.HeadroomBeforeMB, rep.HeadroomAfterMB, rep.AdapterBefore, rep.AdapterAfter, rep.DryRun)
				for _, a := range rep.Actions {
					tid := ""
					if a.TID > 0 {
						tid = fmt.Sprintf(" tid=%d", a.TID)
					}
					fmt.Printf("  %s pid=%d comm=%s age=%ds uuid=%s%s%s\n",
						a.Signal, a.PID, a.Comm, a.AgeS, a.UUID, tid, reapLeaseSuffix(a.LeaseKey))
				}
				for _, w := range rep.Warnings {
					fmt.Fprintf(os.Stderr, "  warning: %s\n", w)
				}
			}
		}
		return nil
	}

	if !*watch {
		if err := runOnce(); err != nil {
			os.Exit(1)
		}
		return
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	ticker := time.NewTicker(*interval)
	defer ticker.Stop()
	for {
		if err := runOnce(); err != nil {
			fmt.Fprintf(os.Stderr, "sched reap: %v\n", err)
		}
		select {
		case <-ticker.C:
		case <-stop:
			return
		}
	}
}

func loadLeaseAdapterPIDs() map[int]string {
	out := map[int]string{}
	leases, _, err := sched.OpenStore("").Snapshot()
	if err != nil {
		return out
	}
	for _, l := range leases {
		if l.AdapterPID > 0 {
			out[l.AdapterPID] = l.Key
		}
	}
	return out
}

func logReapEvent(path string, maxBytes int64, event string, rep sched.ReapReport) {
	line := reapLogLine{TS: time.Now().Format(time.RFC3339), Event: event, ReapReport: rep}
	data, err := json.Marshal(line)
	if err != nil {
		fmt.Fprintf(os.Stderr, "sched reap: marshal log: %v\n", err)
		return
	}
	if err := appendRotatingLog(path, maxBytes, data); err != nil {
		fmt.Fprintf(os.Stderr, "sched reap: write log %s: %v\n", path, err)
	}
}

func printReapJSON(rep sched.ReapReport) {
	line := reapLogLine{TS: time.Now().Format(time.RFC3339), Event: "reap", ReapReport: rep}
	data, err := json.Marshal(line)
	if err != nil {
		return
	}
	fmt.Println(string(data))
}

func appendRotatingLog(path string, maxBytes int64, line []byte) error {
	if path == "" {
		return nil
	}
	if maxBytes > 0 {
		if fi, err := os.Stat(path); err == nil && fi.Size() >= maxBytes {
			_ = os.Rename(path, path+".1")
		}
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(append(line, '\n'))
	return err
}

func reapLeaseSuffix(key string) string {
	if key == "" {
		return ""
	}
	return " lease=" + key
}

func reapIntOr(p *int, def int) int {
	if p != nil {
		return *p
	}
	return def
}

func reapBoolOr(p *bool, def bool) bool {
	if p != nil {
		return *p
	}
	return def
}
