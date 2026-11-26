package main

// bridge agent —— remote agent 驱动的管理入口。
//
// 本文件只实现本 P0 会话负责的部分：
//   - create <id>：自动创建流水线（探环境→装 adapter→配认证→渲染 spec→注册→冒烟→登记）
//   - list：展示已知 agent 的 manifest / 注册 / 安装 / 冒烟状态
//
// 通用层五条命令（load/unload/status/reconcile）由另一条线在 cmd/bridge/agent.go
// 里实现（同分支不同文件时以他们的为准）。为避免两套冲突实现，本文件不注册
// load/unload/status/reconcile 的 case；那些分派留给通用层。本文件只暴露
// create/list，并在 dispatch 里以 memo 的形式注明接线点。
//
// 安全：create 的注册步骤只在本地 codeg API（:3080 + 进程 token）可用时执行；
// 冒烟用真实读文件任务。认证不通时干净失败，绝不伪造通过。

import (
	"context"
	"flag"
	"fmt"
	"os"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/stickland1101/bridge/internal/agents"
)

// cmdAgent 分派 agent 子命令。只处理本 P0 的 create/list；
// 其余子命令（load/unload/status/reconcile）由通用层实现，这里不接管。
func cmdAgent(args []string) {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, agentUsage)
		os.Exit(2)
	}
	switch args[0] {
	case "create":
		cmdAgentCreate(args[1:])
	case "list":
		cmdAgentList(args[1:])
	case "help", "-h", "--help":
		fmt.Fprintln(os.Stderr, agentUsage)
	default:
		// 明确提示：这些命令属于通用层，本 P0 不实现，避免误以为缺失。
		fmt.Fprintf(os.Stderr, "agent 子命令 %q 不归本 P0 驱动会话实现（load/unload/status/reconcile 属通用层）\n\n", args[0])
		fmt.Fprintln(os.Stderr, agentUsage)
		os.Exit(2)
	}
}

const agentUsage = `用法:
  bridge agent create <id> [flags]   自动创建：探环境→装 adapter→配认证→渲染 spec→注册→冒烟→登记
  bridge agent list [-json]          列出已知 agent 的 manifest / 注册 / 安装 / 冒烟状态

create 参数:
  -resident           登记为常驻（默认按需 resident=false）
  -skip-register      只跑到「渲染 spec」为止（认证调查/离线验证用，不注册）
  -dry-run            只探测与打印计划，不安装/不注册/不写盘
  -api-key KEY        直接提供网关 key（否则读 CODEBUDDY_API_KEY 或 ~/.config/bridge/acp-remote.env）
  -prefix DIR         隔离安装前缀（默认 ~/.local/share/bridge/agents/<id>）
  -manifest PATH      登记到指定 manifest（默认 ~/.config/bridge/remote-agents.yaml）
  -timeout DUR        安装/冒烟整体超时（默认 8m）`

// cmdAgentCreate 执行自动创建流水线。
//
// 参数约定与 executor/session 一致：子命令之后第一个 token 是 agent id，
// 其余是 flag（`bridge agent create codebuddy-remote -dry-run`）。
// 不能用 "parse 全部再取 fs.Arg(0)"：Go flag 遇首个非 flag 即停，
// id 之后的 flag 会被静默吞掉（曾导致 -dry-run 失效、误注册到真实 codeg）。
func cmdAgentCreate(args []string) {
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		fmt.Fprintln(os.Stderr, "用法: bridge agent create <id> [flags]（id 必须紧跟 create）")
		os.Exit(2)
	}
	id := args[0]
	fs := flag.NewFlagSet("agent create", flag.ExitOnError)
	resident := fs.Bool("resident", false, "登记为常驻（默认按需）")
	skipRegister := fs.Bool("skip-register", false, "只渲染 spec，不注册")
	dryRun := fs.Bool("dry-run", false, "只探测与打印计划，不安装/不注册/不写盘")
	apiKey := fs.String("api-key", "", "直接提供网关 key（否则读环境或 env 文件）")
	prefix := fs.String("prefix", "", "隔离安装前缀")
	manifest := fs.String("manifest", "", "manifest 路径")
	timeout := fs.Duration("timeout", 8*time.Minute, "整体超时")
	fs.Parse(args[1:])

	if _, err := agents.MustGet(id); err != nil {
		fmt.Fprintf(os.Stderr, "%v\n", err)
		os.Exit(2)
	}

	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()

	opts := agents.CreateOptions{
		Prefix:       *prefix,
		AuthKey:      *apiKey,
		SkipRegister: *skipRegister,
		DryRun:       *dryRun,
		Resident:     *resident,
		ManifestPath: *manifest,
		Logf:         func(format string, a ...any) { fmt.Printf("  "+format+"\n", a...) },
	}

	// 注册后端：dry-run / skip-register 不需要 codeg；需要时再发现（发现不了就报错）。
	if !*dryRun && !*skipRegister {
		reg, err := agents.DiscoverCodeg("/proc")
		if err != nil {
			fmt.Fprintf(os.Stderr, "无法连接本地 codeg API（:3080 服务 token）：%v\n", err)
			fmt.Fprintln(os.Stderr, "提示：注册步骤需要 codeg-server 在本机运行；离线只想验证到 spec 可用 -skip-register。")
			os.Exit(1)
		}
		opts.Registrar = reg
	}

	fmt.Printf("bridge agent create %s\n", id)
	res, err := agents.Create(ctx, id, opts)
	if err != nil {
		fmt.Fprintf(os.Stderr, "\n创建失败: %v\n", err)
		os.Exit(1)
	}

	// 摘要。
	fmt.Printf("\n完成：\n")
	fmt.Printf("  adapter   : %s\n", res.Installed)
	if res.NodeVer != "" {
		fmt.Printf("  node      : %s\n", res.NodeVer)
	}
	fmt.Printf("  spec      : %s\n", res.SpecPath)
	if res.Registered {
		fmt.Printf("  注册      : 已注册（已在 acp_list_custom_agents 核对）\n")
	} else {
		fmt.Printf("  注册      : 跳过\n")
	}
	if res.Smoke.OK {
		fmt.Printf("  冒烟      : 通过（tool_calls=%d, stop=%s）\n", res.Smoke.ToolCalls, res.Smoke.StopReason)
	} else if res.Manifest != "" {
		fmt.Printf("  冒烟      : —\n")
	}
	if res.Manifest != "" {
		fmt.Printf("  manifest  : %s\n", res.Manifest)
	}
}

// cmdAgentList 展示已知 agent 状态。
func cmdAgentList(args []string) {
	fs := flag.NewFlagSet("agent list", flag.ExitOnError)
	asJSON := fs.Bool("json", false, "输出 JSON")
	manifestPath := fs.String("manifest", "", "manifest 路径")
	statusPath := fs.String("status", "", "状态文件路径")
	fs.Parse(args)

	mp := *manifestPath
	if mp == "" {
		mp = agents.DefaultManifestPath()
	}
	sp := *statusPath
	if sp == "" {
		sp = agents.DefaultStatusPath()
	}
	mf, err := agents.LoadManifest(mp)
	if err != nil {
		fmt.Fprintf(os.Stderr, "读取 manifest 失败: %v\n", err)
		os.Exit(1)
	}
	st, err := agents.LoadStatusFile(sp)
	if err != nil {
		st = &agents.AgentStatusFile{}
	}
	rows := agents.BuildRows(mf, st)

	if *asJSON {
		fmt.Printf("[")
		for i, r := range rows {
			if i > 0 {
				fmt.Printf(",")
			}
			fmt.Printf("\n  {\"registry_id\":%q,\"resident\":%v,\"registration\":%q,\"installed\":%v,\"pin\":%q}",
				r.RegistryID, r.Resident, r.Registration, r.Installed, r.Pin)
		}
		fmt.Printf("\n]\n")
		return
	}

	tw := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "AGENT\tRESIDENT\tREGISTRATION\tINSTALLED\tPIN\tAUTH")
	for _, r := range rows {
		res := "按需"
		if r.Resident {
			res = "常驻"
		} else if !r.HasManifest {
			res = "—"
		}
		inst := "未装"
		if r.Installed {
			inst = "已装"
			if r.InstalledVersion != "" {
				inst += " " + r.InstalledVersion
			}
		}
		pin := r.Pin
		if pin == "" {
			pin = "—"
		}
		auth := r.AuthKind
		if auth == "" {
			auth = "—"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", r.RegistryID, res, r.Registration, inst, pin, auth)
	}
	tw.Flush()
}
