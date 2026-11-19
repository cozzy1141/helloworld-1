package main

import (
	"context"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/stickland1101/bridge/internal/dash"
	"github.com/stickland1101/bridge/internal/proto"
	"github.com/stickland1101/bridge/internal/server"
)

// cmdDash 在控制面跑只读面板：聚合全部后端的容量与主机画像。
//
// 它与 serve 是两种东西：serve 在执行端提供能力，dash 在控制面只看不干。
// 所以 dash 不需要 token，只认自己的 -auth；采集走各后端的 HMAC 客户端。
func cmdDash(args []string) {
	fs := flag.NewFlagSet("dash", flag.ExitOnError)
	listen := fs.String("listen", "127.0.0.1:8765", "监听地址（默认仅回环）")
	auth := fs.String("auth", "", "HTTP Basic 认证 user:pass；绑非回环地址时必填")
	interval := fs.Int("interval", 5, "采集间隔秒")
	hist := fs.Int("history", 90, "每个后端保留的趋势点数")
	cfg := fs.String("config", "", "后端配置文件")
	fs.Parse(args)

	opts := dash.Options{Listen: *listen, Interval: time.Duration(*interval) * time.Second, Auth: *auth}
	if err := dash.CheckOptions(opts); err != nil {
		fmt.Fprintf(os.Stderr, "参数非法: %v\n", err)
		os.Exit(2)
	}

	rt := mustRouter(*cfg)
	col := dash.New(rt, *hist, func() proto.SysInfo { return server.CollectSysInfo("local", "/") })

	srv := &http.Server{
		Addr:              *listen,
		Handler:           col.Handler(*auth),
		ReadHeaderTimeout: 10 * time.Second,
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	go col.Run(ctx, opts.Interval)

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		fmt.Fprintf(os.Stderr, "监听 %s 失败: %v\n", *listen, err)
		os.Exit(1)
	}
	fmt.Printf("bridge dash 已启动: http://%s/  采集 %ds · 历史 %d 点 · 认证 %s\n",
		displayAddr(ln.Addr().String()), *interval, *hist, authState(*auth))

	go func() {
		<-ctx.Done()
		shut, c2 := context.WithTimeout(context.Background(), 3*time.Second)
		defer c2()
		_ = srv.Shutdown(shut)
	}()
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		fmt.Fprintf(os.Stderr, "服务退出: %v\n", err)
		os.Exit(1)
	}
}

func authState(a string) string {
	if a == "" {
		return "关闭（仅回环）"
	}
	user, _, _ := strings.Cut(a, ":")
	return "Basic " + user
}

// displayAddr 把 0.0.0.0:8765 展示成 127.0.0.1:8765，免得运维以为要访问 0.0.0.0。
func displayAddr(addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return addr
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return host + ":" + port
}
