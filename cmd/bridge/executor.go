package main

// executor 子命令是"执行端接入"的唯一入口。
//
//	bridge executor ls                     已接入的执行端（策略 / 配置 / 漂移）
//	bridge executor show <name>            单个执行端的策略推导结果（含 relay 命令）
//	bridge executor apply [-name N] [-dry-run]
//	                                       把策略同步进 backends.json / sched.json
//	bridge executor check                  比对策略与配置，有漂移则退出码 1
//	bridge executor relay [-name colab] [-print]
//	                                       用策略参数起 relay（token 实时读）
//
// 边界：策略文件由执行端侧（如 colab-lab）写，bridge 只负责把它变成控制面的
// backends.json / sched.json / relay 参数。执行端不需要知道这些文件的存在。

import (
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/stickland1101/bridge/internal/executor"
)

func cmdExecutor(args []string) {
	const usage = "用法: bridge executor ls|show <name>|apply|check|relay [-dir DIR] [-name NAME] [-dry-run] [-no-mode] [-print] [-json]"
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	sub := args[0]
	fs := flag.NewFlagSet("executor "+sub, flag.ExitOnError)
	dir := fs.String("dir", "", "策略目录（默认 ~/.config/bridge/executors）")
	name := fs.String("name", "", "只处理这一份策略")
	backendsPath := fs.String("config", "", "backends.json 路径")
	schedPath := fs.String("sched", "", "sched.json 路径")
	dryRun := fs.Bool("dry-run", false, "只报告，不写文件")
	noMode := fs.Bool("no-mode", false, "不补 sched.json 的 mode")
	printOnly := fs.Bool("print", false, "只打印 relay 参数，不启动")
	ifIdle := fs.Bool("if-idle", false, "端口已在监听就安静退出 0（cron 用：没坏就不动）")
	jsonOut := fs.Bool("json", false, "JSON 输出")
	fs.Parse(args[1:])

	polDir := *dir
	if polDir == "" {
		polDir = executor.DefaultDir()
	}
	opts := executor.Options{
		BackendsPath: *backendsPath,
		SchedPath:    *schedPath,
		DryRun:       *dryRun,
		NoMode:       *noMode,
	}

	pols, err := loadPolicies(polDir, *name)
	if err != nil {
		fmt.Fprintf(os.Stderr, "读取策略失败: %v\n", err)
		os.Exit(1)
	}

	switch sub {
	case "ls":
		printExecutorList(pols, opts, *jsonOut)
	case "show":
		if len(pols) != 1 {
			fmt.Fprintf(os.Stderr, "show 需要唯一一份策略（可用 -name 指定），当前 %d 份\n", len(pols))
			os.Exit(2)
		}
		printExecutorShow(pols[0], opts)
	case "apply":
		results, err := executor.Apply(pols, opts)
		if err != nil {
			fmt.Fprintf(os.Stderr, "apply 失败: %v\n", err)
			os.Exit(1)
		}
		printApplyResults(results, *dryRun, *jsonOut)
	case "check":
		drift, err := executor.Check(pols, opts)
		if err != nil {
			fmt.Fprintf(os.Stderr, "check 失败: %v\n", err)
			os.Exit(1)
		}
		if *jsonOut {
			_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"drift": drift, "ok": len(drift) == 0})
		} else if len(drift) == 0 {
			fmt.Printf("配置与策略一致（%d 个执行端）\n", len(pols))
		} else {
			fmt.Println("配置已漂移（执行 bridge executor apply 修复）：")
			for _, d := range drift {
				fmt.Println("  -", d)
			}
		}
		if len(drift) > 0 {
			os.Exit(1)
		}
	case "relay":
		if len(pols) != 1 {
			fmt.Fprintf(os.Stderr, "relay 需要唯一一份策略（可用 -name 指定），当前 %d 份\n", len(pols))
			os.Exit(2)
		}
		p := pols[0]
		argv := p.RelayArgs() // 首元素就是 "relay"，直接交给 cmdRelay
		if *printOnly {
			fmt.Println(strings.Join(argv, " "))
			return
		}
		if *ifIdle && portListening(p.RelayListen()) {
			// 已经是活的：不动它。cron 每分钟跑一次，不能每次都重启。
			fmt.Printf("%s 已在监听，跳过\n", p.RelayListen())
			return
		}
		// 直接进 relay 主循环：参数全部来自策略，命令行里不再有端口/密钥。
		cmdRelay(argv[1:])
	default:
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
}

// loadPolicies 读取策略；-name 时只读那一份（便于灰度接入单个执行端）。
func loadPolicies(dir, name string) ([]executor.Policy, error) {
	if name != "" {
		p, err := executor.Load(filepath.Join(dir, name+".json"))
		if err != nil {
			return nil, err
		}
		return []executor.Policy{p}, nil
	}
	pols, err := executor.LoadDir(dir)
	if err != nil {
		return nil, err
	}
	if len(pols) == 0 {
		return nil, fmt.Errorf("%s 下没有 *.json 策略", dir)
	}
	return pols, nil
}

func printExecutorList(pols []executor.Policy, opts executor.Options, jsonOut bool) {
	drift, driftErr := executor.Check(pols, opts)
	driftSet := map[string]bool{}
	for _, d := range drift {
		if i := strings.Index(d, ":"); i > 0 {
			driftSet[d[:i]] = true
		}
	}
	if jsonOut {
		type row struct {
			executor.Policy
			Drift bool   `json:"drift"`
			Error string `json:"error,omitempty"`
		}
		rows := make([]row, 0, len(pols))
		for _, p := range pols {
			r := row{Policy: p, Drift: driftSet[p.Name]}
			if driftErr != nil {
				r.Error = driftErr.Error()
			}
			rows = append(rows, r)
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"executors": rows})
		return
	}
	tw := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "名字\t类型\t后端地址\trelay 监听\t会话\t密钥\t配置")
	for _, p := range pols {
		state := "已同步"
		if driftSet[p.Name] {
			state = "漂移"
		}
		if driftErr != nil {
			state = "未知"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%d\t%d 字符\t%s\n",
			p.Name, kindLabel(p), p.BackendURL(), p.RelayListen(),
			p.MaxConcurrent, p.SecretLen(), state)
	}
	tw.Flush()
	if driftErr != nil {
		fmt.Fprintf(os.Stderr, "（无法比对配置：%v）\n", driftErr)
	}
	for _, d := range drift {
		fmt.Println("  漂移:", d)
	}
}

func kindLabel(p executor.Policy) string {
	if p.IsColab() {
		return "colab"
	}
	return "常驻"
}

func printExecutorShow(p executor.Policy, opts executor.Options) {
	opts.DryRun = true
	changes, _ := executor.Check([]executor.Policy{p}, opts)
	fmt.Printf("策略    %s/%s.json\n", executor.DefaultDir(), p.Name)
	fmt.Printf("类型    %s\n", kindLabel(p))
	fmt.Printf("后端    %s（backends.json 里的 url）\n", p.BackendURL())
	fmt.Printf("relay   -listen %s -backend %s\n", p.RelayListen(), p.RelayBackendArg())
	fmt.Printf("密钥    %s（%d 字符）\n", p.TokenFile, p.SecretLen())
	if p.LeaseFile != "" {
		fmt.Printf("租约    %s\n", p.LeaseFile)
	}
	if p.Tunnel != "" {
		fmt.Printf("隧道    %s（执行端自己拨）\n", p.Tunnel)
	}
	if len(p.Roots) > 0 {
		fmt.Printf("根目录  %s\n", strings.Join(p.Roots, ", "))
	}
	if p.Sessions.Max > 0 {
		fmt.Printf("会话    max=%d idle=%s（须与执行端 -max-sessions 一致）\n", p.Sessions.Max, p.Sessions.Idle)
	}
	if len(p.Sched) > 0 {
		raw, _ := json.Marshal(p.Sched)
		fmt.Printf("调度    %s（写入 sched.json 的 colab 段）\n", raw)
	}
	fmt.Printf("启动    bridge %s\n", strings.Join(p.RelayArgs(), " "))
	if len(changes) == 0 {
		fmt.Println("配置    已同步")
		return
	}
	fmt.Println("配置    待同步：")
	for _, c := range changes {
		fmt.Println("  -", c)
	}
}

func printApplyResults(results []executor.Result, dryRun, jsonOut bool) {
	if jsonOut {
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"dry_run": dryRun, "results": results})
		return
	}
	changed := 0
	for _, r := range results {
		if !r.Changed {
			if !dryRun {
				fmt.Printf("%-10s 无变化\n", r.Name)
			}
			continue
		}
		changed++
		verb := "已更新"
		if dryRun {
			verb = "将更新"
		}
		fmt.Printf("%-10s %s\n", r.Name, verb)
		for _, c := range r.Changes {
			fmt.Printf("  - %s: %s\n", c.Target, c.Detail)
		}
	}
	if changed == 0 && dryRun {
		fmt.Printf("配置与策略一致（%d 个执行端）\n", len(results))
	}
}

// portListening 报告本机端口上是否已经有东西在听。
func portListening(addr string) bool {
	conn, err := net.DialTimeout("tcp", addr, 300*time.Millisecond)
	if err != nil {
		return false
	}
	conn.Close()
	return true
}
