package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"

	"github.com/stickland1101/bridge/internal/agentenv"
	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/pathmap"
	"github.com/stickland1101/bridge/internal/router"
)

func cmdExec(args []string) {
	fs := flag.NewFlagSet("exec", flag.ExitOnError)
	cwd := fs.String("cwd", "", "远端工作目录（默认取本地当前目录）")
	timeout := fs.Int("timeout", 0, "超时秒数，0 表示用服务端默认")
	cfg := fs.String("config", "", "后端配置文件")
	backend := fs.String("backend", "", "强制指定后端名")
	fs.Parse(args)

	argv := fs.Args()
	if len(argv) == 0 {
		fmt.Fprintln(os.Stderr, "用法: bridge exec [flags] -- <cmd> [args...]")
		os.Exit(2)
	}
	if *cwd == "" {
		*cwd, _ = os.Getwd()
	}
	*cwd = filepath.Clean(*cwd)

	rt := mustRouter(*cfg)
	// 与 shim 保持一致：本地路径先映射成远端路径再提交。
	localCwd := *cwd
	*cwd = pathmap.Map(localCwd, rt.Config().PathMap)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Hour)
	defer cancel()

	b := pickBackend(rt, ctx, *backend, false)
	// 本地后端没有 URL，直接在本机执行，保持与远端一致的行为语义。
	if b.Local {
		lctx, lcancel := ctx, func() {}
		if *timeout > 0 {
			lctx, lcancel = context.WithTimeout(ctx, time.Duration(*timeout)*time.Second)
		}
		defer lcancel()
		cmd := exec.CommandContext(lctx, argv[0], argv[1:]...)
		if ca := agentenv.LocalCABundle(); ca != "" {
			cmd.Env = agentenv.WithCABundleEnv(os.Environ(), ca)
		}
		cmd.Dir = localCwd
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
		err := cmd.Run()
		if err == nil {
			os.Exit(0)
		}
		if lctx.Err() == context.DeadlineExceeded {
			// 与远端 /v1/exec 的 124 对齐，便于脚本统一判断超时。
			os.Exit(124)
		}
		if ee, ok := err.(*exec.ExitError); ok {
			os.Exit(ee.ExitCode())
		}
		fmt.Fprintf(os.Stderr, "bridge exec(local): %v\n", err)
		os.Exit(1)
	}
	code, err := client.New(b).Exec(ctx, client.ExecReq{
		Argv:     argv,
		Cwd:      *cwd,
		TimeoutS: *timeout,
	}, func(ev client.Event) {
		switch ev.T {
		case "out":
			os.Stdout.Write(ev.Bytes())
		case "err":
			os.Stderr.Write(ev.Bytes())
		case "exit":
			if ev.Truncated {
				fmt.Fprintf(os.Stderr, "\n[bridge] 输出被截断\n")
			}
		}
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge exec: %v\n", err)
		os.Exit(1)
	}
	os.Exit(code)
}

func cmdStatus(args []string) {
	fs := flag.NewFlagSet("status", flag.ExitOnError)
	cfg := fs.String("config", "", "后端配置文件")
	verbose := fs.Bool("v", false, "附加各后端主机画像（内存/Swap/负载/磁盘）")
	fs.Parse(args)

	rt := mustRouter(*cfg)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	rows := rt.All(ctx)
	for _, row := range rows {
		printStatusRow(row)
	}
	if *verbose {
		fmt.Println()
		printSysRows(ctx, rt)
	}
}

// printStatusRow 打印单行容量信息。
func printStatusRow(row router.Row) {
	b, h := row.Backend, row.Health
	ok := "no"
	if row.OK {
		ok = "yes"
	}
	note := h.ErrText
	if b.Local {
		note = "本机执行"
	}
	jobs := fmt.Sprintf("%d/%d", h.Active, h.MaxJobs)
	sess := "-"
	if h.MaxSessions > 0 {
		sess = fmt.Sprintf("%d/%d", h.Sessions, h.MaxSessions)
	}
	// 会话与任务分开计槽：只报一个 ACTIVE 会把「4 个空闲 pi」误读成「算力用满」。
	if !b.Local {
		switch {
		case h.MaxSessions > 0 && h.Sessions >= int64(h.MaxSessions):
			note = "会话已饱和"
		case h.MaxJobs > 0 && h.Active >= int64(h.MaxJobs):
			note = "任务已饱和"
		}
	}
	url := b.URL
	if b.Local {
		url = "(local)"
	}
	fmt.Printf("%-10s %-38s %-6s %-8s %-10s %-10s %-6v %s\n",
		b.Name, url, ok,
		fmt.Sprintf("%dms", h.LatencyM),
		jobs, sess,
		h.Session, note)
}

// printSysRows 拉取每个后端的主机画像。
//
// 为什么需要它：分流后真正吃内存的是远端容器，本机监控看不到，OOM（退出码 137）
// 只能事后从日志里发现。把远端 mem/swap/load 拉回控制面，选路前就能判断谁还能接活。
func printSysRows(ctx context.Context, rt *router.Router) {
	fmt.Printf("%-10s %-18s %-16s %-20s %-18s %s\n",
		"BACKEND", "MEM(avail/total)", "SWAP(used/total)", "LOAD(1/5/15)", "DISK(used/total)", "PROCS")
	for _, b := range rt.Config().Backends {
		var si client.SysInfo
		if b.Local {
			si = localSysInfo(b.Name)
		} else {
			si = client.New(b).SysInfo(ctx)
		}
		if si.ErrText != "" {
			fmt.Printf("%-10s %s\n", b.Name, si.ErrText)
			continue
		}
		fmt.Printf("%-10s %-18s %-16s %-20s %-18s %d\n",
			b.Name,
			fmt.Sprintf("%d/%dMB %s%%", si.MemAvailM, si.MemTotalM, pct(si.MemUsedP)),
			fmt.Sprintf("%d/%dMB", si.SwapUsedM, si.SwapTotal),
			fmt.Sprintf("%.2f/%.2f/%.2f(%d核)", si.Load1, si.Load5, si.Load15, si.CPU),
			fmt.Sprintf("%d/%dMB", si.DiskUsed, si.DiskTotal),
			si.Procs)
	}
}

func pct(v float64) string {
	return strconv.FormatFloat(v, 'f', 1, 64)
}

func mustRouter(path string) *router.Router {
	if path == "" {
		path = defaultConfigPath()
	}
	rt, err := router.Load(path)
	if err != nil {
		fmt.Fprintf(os.Stderr, "加载配置 %s 失败: %v\n", path, err)
		os.Exit(1)
	}
	return rt
}

func pickBackend(rt *router.Router, ctx context.Context, want string, needSession bool) client.Backend {
	if want != "" {
		for _, b := range rt.Config().Backends {
			if b.Name == want {
				return b
			}
		}
		fmt.Fprintf(os.Stderr, "未找到后端 %q\n", want)
		os.Exit(1)
	}
	b, _, err := rt.Pick(ctx, needSession)
	if err != nil {
		fmt.Fprintf(os.Stderr, "无可用后端: %v\n", err)
		os.Exit(1)
	}
	return b
}

// pickRemoteBackend 用于 sync：必须选一个真正的远端执行端。
//
// pickBackend(needSession=false) 会把 local 后端也算作候选；sync 的路径映射
// 是「本地目录 → 远端目录」，落到 local 后端会把远端路径写到本机错误位置。
// 没有远端可用时宁可报错，也不静默改成本机复制。
func pickRemoteBackend(rt *router.Router, ctx context.Context, want string) client.Backend {
	if want != "" {
		for _, b := range rt.Config().Backends {
			if b.Name == want {
				if b.Local {
					fmt.Fprintf(os.Stderr, "sync 需要远端后端，%q 是本机后端\n", want)
					os.Exit(2)
				}
				return b
			}
		}
		fmt.Fprintf(os.Stderr, "未找到后端 %q\n", want)
		os.Exit(1)
	}
	for _, b := range rt.Candidates(ctx, false) {
		if !b.Local {
			return b
		}
	}
	fmt.Fprintln(os.Stderr, "没有可用的远端后端（sync 不支持本机后端）")
	os.Exit(1)
	return client.Backend{}
}
