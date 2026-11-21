package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/sched"
)

// normalizeSchedKey 把命令行参数补成完整的 key。
// 以 / 或 . 开头的按目录规则（cwd:<absolute-path>），否则按会话 id（sid:<id>）。
func normalizeSchedKey(k string) string {
	k = strings.TrimSpace(k)
	if strings.Contains(k, ":") {
		return k
	}
	if strings.HasPrefix(k, "/") || strings.HasPrefix(k, ".") || strings.ContainsRune(k, filepath.Separator) {
		// 真实 key 来自 os.Getwd()，一定是绝对路径；相对路径必须先转绝对，
		// 否则 clear/forget 永远匹配不到。
		if abs, err := filepath.Abs(k); err == nil {
			k = abs
		}
		return "cwd:" + filepath.Clean(k)
	}
	return "sid:" + k
}

// cmdSched 是调度器的观察入口。
//
//	bridge sched status            本地水位、策略、租约
//	bridge sched leases            当前租约表
//	bridge sched why <key>         解释“这条会话会怎么放”（dry-run，不写租约）
func cmdSched(args []string) {
	const usage = "用法: bridge sched status|leases|affinity|why <key>|clear <key>|forget <key>|gc [-config PATH] [-agent claude|pi] [-cwd DIR] [-pin local|backend] [-resume] [-no-affinity]"
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	sub := args[0]
	fs := flag.NewFlagSet("sched "+sub, flag.ExitOnError)
	cfgPath := fs.String("config", "", "后端配置文件")
	agent := fs.String("agent", "claude", "agent 类型")
	cwd := fs.String("cwd", "", "工作目录")
	pin := fs.String("pin", "", "模拟放置规则：local 或后端名")
	resume := fs.Bool("resume", false, "按恢复会话预测（持久 affinity 生效）")
	noAffinity := fs.Bool("no-affinity", false, "忽略持久 affinity")
	full := fs.Bool("full", false, "显示完整会话 id（affinity 列表默认脱敏）")
	flags, rest := splitFlags(args[1:], "resume", "no-affinity", "full")
	fs.Parse(flags)

	policy, mgr := loadSchedPolicy(&logger{})
	switch sub {
	case "status":
		printSchedStatus(policy, mgr)
	case "leases":
		printSchedLeases(mgr)
	case "affinity":
		printSchedAffinity(mgr, *full)
	case "why":
		if len(rest) != 1 {
			fmt.Fprintln(os.Stderr, usage)
			os.Exit(2)
		}
		key := normalizeSchedKey(rest[0])
		whySched(*cfgPath, &policy, mgr, key, *agent, *cwd, *pin, *resume, *noAffinity)
	case "clear":
		if len(rest) != 1 {
			fmt.Fprintln(os.Stderr, usage)
			os.Exit(2)
		}
		key := normalizeSchedKey(rest[0])
		if !mgr.Has(key) {
			fmt.Fprintln(os.Stderr, "未找到租约或亲和:", key)
			os.Exit(1)
		}
		if err := mgr.Clear(key); err != nil {
			fmt.Fprintln(os.Stderr, "清除租约失败:", err)
			os.Exit(1)
		}
		fmt.Println("已清除（租约+亲和）:", key)
	case "forget":
		if len(rest) != 1 {
			fmt.Fprintln(os.Stderr, usage)
			os.Exit(2)
		}
		key := normalizeSchedKey(rest[0])
		if !mgr.HasAffinity(key) {
			fmt.Fprintln(os.Stderr, "未找到亲和:", key)
			os.Exit(1)
		}
		if err := mgr.ForgetAffinity(key); err != nil {
			fmt.Fprintln(os.Stderr, "清除亲和失败:", err)
			os.Exit(1)
		}
		fmt.Println("已清除亲和:", key)
	case "gc":
		n, err := mgr.Reap()
		if err != nil {
			fmt.Fprintln(os.Stderr, "回收租约失败:", err)
			os.Exit(1)
		}
		na, aerr := mgr.PruneAffinity()
		if aerr != nil {
			fmt.Fprintln(os.Stderr, "回收亲和失败:", aerr)
			os.Exit(1)
		}
		fmt.Printf("回收完成，剩余 %d 条租约，%d 条亲和\n", n, na)
	default:
		fmt.Fprintf(os.Stderr, "未知 sched 子命令: %s\n%s\n", sub, usage)
		os.Exit(2)
	}
}

func printSchedStatus(policy sched.Policy, mgr *sched.Manager) {
	st := mgr.Status()
	u := st.Usage
	cg := u.Cgroup
	fmt.Printf("mode:        %s\n", policy.Mode)
	fmt.Printf("policy:      %s\n", sched.DefaultPath())
	fmt.Printf("leases:      %s\n", mgr.Store.Path())
	if st.AffinityPath != "" {
		fmt.Printf("affinity:    %s (%d 条)\n", st.AffinityPath, len(st.Affinities))
	}
	fmt.Printf("cgroup:      %s\n", cg.Path)
	fmt.Printf("memory:      current=%dMB working=%dMB high=%dMB max=%dMB headroom=%dMB\n",
		cg.CurrentMB, cg.WorkingMB, cg.HighMB, cg.MaxMB, st.HeadroomMB)
	fmt.Printf("events:      high=%d max=%d oom_kill=%d\n", cg.HighEvents, cg.MaxEvents, cg.OOMKills)
	fmt.Printf("pressure:    some10=%.2f%% full10=%.2f%%\n", cg.PressureSome10, cg.PressureFull10)
	fmt.Printf("host:        mem_avail=%dMB load1=%.2f cpu=%d\n", u.MemAvailMB, u.Load1, u.CPU)
	fmt.Printf("local procs: agents=%d(%dMB) adapters=%d(%dMB)\n", u.CLICount, u.CLIMB, u.AdapterCount, u.AdapterMB)
	fmt.Printf("budget:      max_local_cli=%d max_local_adapters=%d reserve=%dMB safety=%dMB\n",
		policy.Local.MaxLocalCLI, policy.Local.MaxLocalAdapters, policy.Local.MemReserveMB, policy.Local.SafetyMB)
	fmt.Printf("agents:      ")
	keys := make([]string, 0, len(policy.Agents))
	for k := range policy.Agents {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for i, k := range keys {
		if i > 0 {
			fmt.Print("; ")
		}
		a := policy.Agents[k]
		fmt.Printf("%s(home=%s spill=%s remote=%s)", k, a.Home, a.Spill, a.RemoteMode)
	}
	fmt.Println()
	fmt.Printf("leases live: %d\n", len(st.Leases))
}

func printSchedLeases(mgr *sched.Manager) {
	list, _, err := mgr.Store.Snapshot()
	if err != nil {
		fmt.Fprintln(os.Stderr, "读取租约失败:", err)
		os.Exit(1)
	}
	w := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(w, "KEY\tAGENT\tMODE\tBACKEND\tPID\tADAPTER\tAGE\tEST_LOCAL\tEST_REMOTE\tSESSION")
	now := time.Now().Unix()
	for _, l := range list {
		sess := "-"
		if l.SessionID != "" {
			sess = truncateID(l.SessionID)
		}
		fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%d\t%d\t%s\t%dMB\t%dMB\t%s\n",
			l.Key, l.Agent, l.Mode, l.Backend, l.PID, l.AdapterPID,
			time.Duration(now-l.CreatedAt)*time.Second, l.EstLocalMB, l.EstRemoteMB, sess)
	}
	w.Flush()
}

func printSchedAffinity(mgr *sched.Manager, full bool) {
	list, err := mgr.Affinity.List()
	if err != nil {
		fmt.Fprintln(os.Stderr, "读取亲和失败:", err)
		os.Exit(1)
	}
	w := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(w, "KEY\tAGENT\tBACKEND\tCWD\tAGE\tUPDATED\tSESSION")
	now := time.Now().Unix()
	for _, a := range list {
		age := time.Duration(now-a.CreatedAt) * time.Second
		updated := time.Duration(now-a.UpdatedAt) * time.Second
		key := a.Key
		if !full {
			key = redactSchedKey(key)
		}
		sess := "-"
		// SessionID 在 v1 不写；将来写入了也默认脱敏。
		if a.SessionID != "" {
			sess = truncateID(a.SessionID)
		}
		fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%s\n", key, a.Agent, a.Backend, a.Cwd, age, updated, sess)
	}
	w.Flush()
}

// redactSchedKey 隐藏 sid: 的完整 id：它与可推导的 command id 组合后接近凭据。
func redactSchedKey(key string) string {
	if id := strings.TrimPrefix(key, "sid:"); id != key {
		return "sid:" + truncateID(id)
	}
	return key
}

func truncateID(id string) string {
	if len(id) <= 8 {
		if len(id) <= 2 {
			return "…"
		}
		return id[:len(id)/2] + "…"
	}
	return id[:8] + "…"
}

func whySched(cfgPath string, policy *sched.Policy, mgr *sched.Manager, key, agent, cwd, pin string, resume, noAffinity bool) {
	rt := mustRouter(cfgPath)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if cwd == "" {
		cwd, _ = os.Getwd()
	}
	// dry-run：强制 observe，Decide 只预测不写租约。
	mgr.Policy.Mode = sched.ModeObserve
	d, err := mgr.Decide(sched.Request{
		Key:                key,
		Agent:              agent,
		Cwd:                cwd,
		Pin:                pin,
		RemoteCapable:      remoteCapable(ctx, rt, agent),
		Candidates:         buildSchedCandidates(ctx, rt, agent),
		ConfiguredBackends: configuredBackends(rt),
		Resume:             resume,
		IgnoreAffinity:     noAffinity,
		EstRemoteMB:        policy.RemoteCost(agent),
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, "决策失败:", err)
		os.Exit(1)
	}
	fmt.Printf("key:        %s\n", key)
	fmt.Printf("agent:      %s (class=%s)\n", agent, sched.Class(agent))
	fmt.Printf("pin:        %q\n", pin)
	fmt.Printf("resume:     %v\n", resume)
	if a, ok := mgr.AffinityFor(key); ok && !noAffinity {
		fmt.Printf("affinity:   %s (agent=%s updated=%d)\n", a.Backend, a.Agent, a.UpdatedAt)
	} else {
		fmt.Printf("affinity:   -\n")
	}
	fmt.Printf("would be:   %s / %s\n", d.PredictedMode, d.PredictedBackend)
	fmt.Printf("reason:     %s\n", strings.TrimPrefix(d.Reason, "observe: "))
	fmt.Printf("wait:       %s\n", mgr.WaitFor(d))
	fmt.Printf("local:      headroom=%dMB cli=%d adapters=%d working=%dMB\n",
		d.LocalHeadroomMB, d.LocalCLICount, d.LocalAdapters, d.LocalWorkingMB)
	if len(d.Ordered) > 0 {
		fmt.Printf("remote order: %v\n", d.Ordered)
	}
	rows := rt.All(ctx)
	for _, r := range rows {
		if r.Backend.Local {
			continue
		}
		h := r.Health
		fmt.Printf("backend %-12s ok=%v sessions=%d/%d mem_avail=%dMB working=%dMB high=%dMB max=%dMB load=%.2f cpu=%d can_%s=%v\n",
			r.Backend.Name, r.OK, h.Sessions, h.MaxSessions, h.MemAvailMB, h.MemWorkingMB,
			h.MemHighMB, h.MemMaxMB, h.Load1, h.CPU, sched.Class(agent),
			backendCanAgent(client.Backend{Name: r.Backend.Name, Session: r.Backend.Session, Agents: r.Backend.Agents}, agent))
	}
}
