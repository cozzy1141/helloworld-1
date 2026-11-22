package main

// acp-remote 把 ACP adapter 的 stdio 代理到 bridge 执行端。
//
// 用法示例：
//   acp-remote -backend colab -cwd /home/collin/bridge \
//     -adapter /work/acp-bun/claude-agent-acp \
//     -env ANTHROPIC_AUTH_TOKEN,ANTHROPIC_BASE_URL,... \
//     -set CLAUDE_CODE_EXECUTABLE=/work/acp-bun/claude
//
// 本地只保留一个 Go 进程和 WS 连接；adapter/CLI 全部在远端执行。
// 作为 codeg custom agent 的 command 使用时，codeg 的 agent 环境会进入本进程，
// 由 -env 列表白名单式转发到远端，避免把无关变量带过去。

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/pathmap"
	"github.com/stickland1101/bridge/internal/router"
	"github.com/stickland1101/bridge/internal/sessionclient"
)

var secretKV = regexp.MustCompile(`(?i)([A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|AUTH)[A-Z0-9_]*=)[^\s",\\]+`)

func redactSecrets(s string) string {
	return secretKV.ReplaceAllString(s, "${1}<redacted>")
}

type multiFlag []string

func (m *multiFlag) String() string { return strings.Join(*m, ",") }
func (m *multiFlag) Set(v string) error {
	*m = append(*m, v)
	return nil
}

func defaultConfigPath() string {
	if v := os.Getenv("BRIDGE_CONFIG"); v != "" {
		return v
	}
	if u, err := user.Current(); err == nil && u.HomeDir != "" {
		return filepath.Join(u.HomeDir, ".config", "bridge", "backends.json")
	}
	return "/etc/bridge/backends.json"
}

func pickRemote(rt *router.Router, ctx context.Context, want string) client.Backend {
	if want != "" {
		for _, b := range rt.Config().Backends {
			if b.Name == want {
				if b.Local {
					fail("后端 %q 是本机后端；acp-remote 需要远端", want)
				}
				return b
			}
		}
		fail("未找到后端 %q", want)
	}
	b, _, err := rt.Pick(ctx, true)
	if err != nil {
		fail("无可用后端: %v", err)
	}
	if b.Local {
		fail("路由选中了本机后端；请用 -backend 指定远端")
	}
	return b
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "acp-remote: "+format+"\n", args...)
	os.Exit(1)
}

func main() {
	fs := flag.NewFlagSet("acp-remote", flag.ExitOnError)
	backend := fs.String("backend", "", "远端后端名（必填或由路由选择）")
	cfgPath := fs.String("config", "", "backends.json 路径")
	cwd := fs.String("cwd", "", "本地工作目录（会按 path_map 映射到远端）")
	adapter := fs.String("adapter", "", "远端 adapter 可执行文件路径")
	envKeys := fs.String("env", "ANTHROPIC_AUTH_TOKEN,ANTHROPIC_BASE_URL,ANTHROPIC_API_KEY,ANTHROPIC_MODEL,ANTHROPIC_DEFAULT_FABLE_MODEL,ANTHROPIC_DEFAULT_HAIKU_MODEL,ANTHROPIC_DEFAULT_OPUS_MODEL,ANTHROPIC_DEFAULT_SONNET_MODEL,ANTHROPIC_REASONING_MODEL,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,CLAUDE_CODE_ATTRIBUTION_HEADER,CLAUDE_CODE_EXECUTABLE,CLAUDE_CONFIG_DIR,NODE_OPTIONS,UV_THREADPOOL_SIZE,PI_ACPINATOR_PI_BIN,PI_ACPINATOR_APPROVAL,PI_ACP_APPROVAL_MODE", "逗号分隔的本地环境变量白名单")
	var sets multiFlag
	fs.Var(&sets, "set", "额外下发 KEY=VALUE，可重复（覆盖 -env）")
	verbose := fs.Bool("log", false, "把 session 生命周期日志写到 stderr")
	fs.Parse(os.Args[1:])

	if *adapter == "" && fs.NArg() > 0 {
		*adapter = fs.Arg(0)
	}
	if *adapter == "" {
		fmt.Fprintln(os.Stderr, "用法: acp-remote -backend NAME -adapter /remote/path [adapter args...] [-env K1,K2] [-set K=V]...")
		os.Exit(2)
	}
	adapterArgs := fs.Args()
	if len(adapterArgs) > 0 && adapterArgs[0] == *adapter {
		adapterArgs = adapterArgs[1:]
	}
	if *cfgPath == "" {
		*cfgPath = defaultConfigPath()
	}
	rt, err := router.Load(*cfgPath)
	if err != nil {
		fail("加载配置 %s: %v", *cfgPath, err)
	}
	localCwd := *cwd
	if localCwd == "" {
		localCwd, _ = os.Getwd()
	}
	localCwd = filepath.Clean(localCwd)
	remoteCwd := pathmap.Map(localCwd, rt.Config().PathMap)

	ctx := context.Background()
	b := pickRemote(rt, ctx, *backend)

	argv := []string{"/usr/bin/env"}
	for _, k := range strings.Split(*envKeys, ",") {
		k = strings.TrimSpace(k)
		if k == "" {
			continue
		}
		if v, ok := os.LookupEnv(k); ok {
			argv = append(argv, k+"="+v)
		}
	}
	argv = append(argv, sets...)
	argv = append(argv, *adapter)
	argv = append(argv, adapterArgs...)

	in := sessionclient.NewInput(8 << 20)
	go in.Feed(os.Stdin)

	logf := func(format string, args ...any) {
		if *verbose {
			// 远端 Meta 帧会带完整 argv（含环境变量）；日志必须脱敏。
			fmt.Fprintf(os.Stderr, "[acp-remote] %s\n", redactSecrets(fmt.Sprintf(format, args...)))
		}
	}
	c := client.New(b)
	res := sessionclient.Run(ctx, sessionclient.Config{
		Dial: func(dctx context.Context) (*websocket.Conn, error) {
			return c.Session(dctx, remoteCwd, argv)
		},
		Input:         in,
		Stdout:        os.Stdout,
		Stderr:        os.Stderr,
		Logf:          logf,
		MaxAttempts:   1,
		FirstAttempts: 1,
		PingEvery:     25 * time.Second,
	})
	if res.Exited {
		os.Exit(res.Code)
	}
	if res.NeverConnected {
		fail("远端会话未建立: %s", res.Reason)
	}
	fail("远端会话异常结束: %s (code=%d)", res.Reason, res.Code)
}
