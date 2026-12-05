package main

// executor onboard/offboard 的 CLI 落地（计划与渲染在 internal/executor）。
//
//	dry-run：打印全部将做的事，一字不落盘（不生成 token、不写策略、
//	         不碰 backends.json/relay-control/colab-control）；
//	真实执行：onboard 写 token(0600)+策略并 Apply 派生 backends；
//	         offboard 排空→等会话→删策略→注销后端→停 relay 组→删 token。
//	         nginx 片段只输出不改宿主文件（清单里写明三方同步步骤）；
//	         relay 组启停只写 relay-control.json，进程本身由监管托管。

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/executor"
	"github.com/stickland1101/bridge/internal/relayctl"
	"github.com/stickland1101/bridge/internal/sched"
)

func runExecutorOnboard(polDir string, opts executor.Options, o executor.OnboardOptions, jsonOut bool) {
	existing, err := executor.LoadDir(polDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "读取已有策略失败: %v\n", err)
		os.Exit(1)
	}
	if opts.DryRun {
		// dry-run 只为展示计划：同名策略已存在时不阻断（计划仍算得出），
		// 端口分配把同名那份排除在占用外，其余策略照常占位。
		effName := o.Name
		if effName == "" {
			effName = o.Provider
		}
		kept := existing[:0]
		for _, p := range existing {
			if p.Name != effName {
				kept = append(kept, p)
			}
		}
		existing = kept
	}
	plan, err := executor.PlanOnboard(o, existing)
	if err != nil {
		fmt.Fprintf(os.Stderr, "onboard 计划失败: %v\n", err)
		os.Exit(1)
	}
	p := plan.Policy
	if jsonOut {
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"dry_run": opts.DryRun, "plan": plan})
		if opts.DryRun {
			return
		}
	} else {
		mode := ""
		if opts.DryRun {
			mode = " [dry-run]"
		}
		fmt.Printf("onboard %s (provider=%s kind=%s)%s\n", p.Name, p.Provider, p.Kind, mode)
		fmt.Printf("  token     %s（0600，生成时不回显值）\n", p.TokenFile)
		fmt.Printf("  后端      %d -> %s\n", plan.BackendPort, p.EffectiveBackendURL())
		fmt.Printf("  relay     %d register %s\n", plan.RelayPort, plan.RegisterPath)
		fmt.Printf("  max_concurrent %d priority %d agents %s roots %s\n", p.MaxConcurrent, p.Priority, strings.Join(p.Agents, ","), strings.Join(p.Roots, ","))
		fmt.Println("步骤:")
		for _, s := range plan.Steps {
			fmt.Println("  -", s)
		}
		fmt.Println("nginx snippet:")
		fmt.Println(plan.NginxSnippet)
		fmt.Println("canonical 同步清单:")
		for _, s := range plan.CanonicalChecklist {
			fmt.Println("  -", s)
		}
		fmt.Println("bootstrap 包:")
		fmt.Println(plan.BootstrapPackage)
		fmt.Println("验证门清单:")
		for _, s := range plan.VerifyChecklist {
			fmt.Println("  -", s)
		}
		if opts.DryRun {
			fmt.Println("[dry-run] 未写入任何文件（token/策略/backends 均未生成）")
			return
		}
	}

	// 真实执行：token → 策略 → Apply 派生 backends.json。
	if err := executor.WriteTokenFile(p.TokenFile); err != nil {
		fmt.Fprintf(os.Stderr, "生成 token 失败: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("已生成 token 文件 %s（0600）\n", p.TokenFile)
	if err := executor.WritePolicyFile(polDir, p); err != nil {
		fmt.Fprintf(os.Stderr, "写策略失败: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("已写策略 %s\n", filepath.Join(polDir, p.Name+".json"))
	loaded, err := executor.Load(filepath.Join(polDir, p.Name+".json"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "回读策略失败: %v\n", err)
		os.Exit(1)
	}
	applyOpts := opts
	applyOpts.DryRun = false
	results, err := executor.Apply([]executor.Policy{loaded}, applyOpts)
	if err != nil {
		fmt.Fprintf(os.Stderr, "apply 失败: %v\n", err)
		os.Exit(1)
	}
	if !jsonOut {
		printApplyResults(results, false, false)
		fmt.Println("后续（人工/监管清单，见上）：nginx snippet 三方同步、重启 relay 使新组生效、执行端装 bootstrap 并起 serve，再逐项验证门打勾。")
	}
}

func runExecutorOffboard(polDir string, opts executor.Options, name string, controlPath string, timeout time.Duration, jsonOut bool) {
	if strings.TrimSpace(name) == "" {
		fmt.Fprintln(os.Stderr, "offboard 需要 -name <n>")
		os.Exit(2)
	}
	p, err := executor.Load(filepath.Join(polDir, name+".json"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "读取策略失败: %v\n", err)
		os.Exit(1)
	}
	plan := executor.PlanOffboard(p)
	if jsonOut {
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"dry_run": opts.DryRun, "plan": plan})
		if opts.DryRun {
			return
		}
	} else {
		mode := ""
		if opts.DryRun {
			mode = " [dry-run]"
		}
		fmt.Printf("offboard %s (provider=%s kind=%s)%s\n", p.Name, p.Provider, plan.Kind, mode)
		fmt.Printf("  后端      %d -> %s\n", plan.BackendPort, p.EffectiveBackendURL())
		fmt.Printf("  relay     %d register %s\n", plan.RelayPort, plan.RegisterPath)
		fmt.Printf("  token     %s（吊销时删除，值不回显）\n", p.TokenFile)
		fmt.Println("步骤:")
		for _, s := range plan.Steps {
			fmt.Println("  -", s)
		}
		fmt.Println("吊销/同步清单:")
		for _, s := range plan.Checklist {
			fmt.Println("  -", s)
		}
		if opts.DryRun {
			fmt.Println("[dry-run] 未写入任何文件（未排空、未注销、token 未吊销）")
			return
		}
	}

	// 1) 排空：colab-control 按后端名键控（resident 同样生效，见 sched）。
	mgr := offboardSchedManager()
	if err := mgr.ColabDrain(p.Name, timeout, "offboard"); err != nil {
		fmt.Fprintf(os.Stderr, "警告：设置排空失败（继续摘除）：%v\n", err)
	} else {
		fmt.Printf("已排空 %s（%s 内不接新会话）\n", p.Name, timeout)
	}
	// 2) 等在跑会话迁移/结束，超时强制。
	remaining, forced := executor.WaitSessions(context.Background(), p.BackendURL(), timeout, 500*time.Millisecond)
	if forced {
		fmt.Printf("警告：等待超时仍有 %d 个会话在跑，强制摘除（在途会话将被切断）\n", remaining)
	} else {
		fmt.Println("后端会话已归零（或后端已不在，视为归零）")
	}
	// 3) 删策略 + 注销 backends/state。
	if err := os.Remove(filepath.Join(polDir, p.Name+".json")); err != nil && !os.IsNotExist(err) {
		fmt.Fprintf(os.Stderr, "删策略失败: %v\n", err)
		os.Exit(1)
	}
	deregOpts := opts
	deregOpts.DryRun = false
	removed, err := executor.DeregisterBackend(p.Name, deregOpts)
	if err != nil {
		fmt.Fprintf(os.Stderr, "注销后端失败: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("已注销后端 %s（backends/executors 状态移除=%v）\n", p.Name, removed)
	// 4) relay 组：没有其它策略共用该 relay 端口才整组 disabled。
	remainingPols, _ := executor.LoadDir(polDir)
	shared := false
	for _, rp := range remainingPols {
		if rp.Listen.Relay == p.Listen.Relay {
			shared = true
			break
		}
	}
	if !shared && p.Listen.Relay != 0 {
		gid := fmt.Sprintf("%d", p.Listen.Relay)
		if err := relayctl.UpdateControl(controlPath, func(f *relayctl.ControlFile) error {
			f.Set(gid, false, "offboard", time.Now())
			return nil
		}); err != nil {
			fmt.Fprintf(os.Stderr, "警告：停用 relay 组 %s 失败：%v\n", gid, err)
		} else {
			fmt.Printf("已在 relay-control 停用组 %s（%s）\n", gid, controlPath)
		}
	} else if shared {
		fmt.Printf("relay 组 %d 仍有其它策略共用：只摘本后端，不停整组\n", p.Listen.Relay)
	}
	// 5) 吊销 token + 清排空开关。
	if p.TokenFile != "" {
		if err := os.Remove(p.TokenFile); err != nil && !os.IsNotExist(err) {
			fmt.Fprintf(os.Stderr, "吊销 token 失败: %v\n", err)
			os.Exit(1)
		}
		fmt.Printf("已吊销 token 文件 %s\n", p.TokenFile)
	}
	_ = mgr.ColabResume(p.Name)
	if !jsonOut {
		fmt.Println("后续（人工清单，见上）：nginx 移除 register location 三方同步、执行端侧停 serve。")
	}
}

// offboardSchedManager 装配 sched 管理器（只为 ColabDrain/Resume 写控制文件）。
func offboardSchedManager() *sched.Manager {
	p, err := sched.LoadPolicy(sched.DefaultPath())
	if err != nil {
		p = sched.DefaultPolicy()
	}
	return sched.NewManager(p, nil)
}
