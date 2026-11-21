package main

// 本文件只负责解析参数、开端口、处理信号；转发逻辑在 internal/relay。
//
// relay 是反向连接模式下的“汇聚点/中继”：
//
//   执行端 serve -connect ws://relay:PORT   主动外连并注册
//   控制面 shim 仍按原方式 HTTP/WSS 访问某个“虚拟后端地址”
//
// relay 为每个已注册后端在本机开一个监听端口（通过 -backend name=:port 指定），
// shim 的 backends.json 里把该后端的 url 指向这个本地端口。relay 把进来的每条
// TCP 连接映射成反向隧道上的一条逻辑流，转发给执行端；执行端把流接到自己的
// serve.Handler。字节原样透传，HMAC 签名首尾一致——relay 不解析业务字节。
//
// 空载语义：没有任何执行端挂载时，本后端“不存在”——后端端口上的请求立即
// 收到 503（空响应），shim 的健康探测因此判其不可用，会话回落到 local agent。
// 不做任何唤醒/启停。这是“空载即不生效”的核心。

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/stickland1101/bridge/internal/relay"
)

// backendSpec: name=listenAddr，可重复指定。
type backendSpec struct {
	Name string
	Addr string
}

type backendList []backendSpec

func (b *backendList) String() string {
	parts := make([]string, 0, len(*b))
	for _, s := range *b {
		parts = append(parts, s.Name+"="+s.Addr)
	}
	return strings.Join(parts, ",")
}

func (b *backendList) Set(v string) error {
	name, addr, ok := strings.Cut(v, "=")
	if !ok || name == "" || addr == "" {
		return fmt.Errorf("格式应为 name=:port，收到 %q", v)
	}
	*b = append(*b, backendSpec{Name: name, Addr: addr})
	return nil
}

func cmdRelay(args []string) {
	fs := flag.NewFlagSet("relay", flag.ExitOnError)
	listen := fs.String("listen", ":8780", "注册端点监听地址（WS，执行端主动连这里）")
	tokenEnv := fs.String("token-env", "RELAY_TOKEN", "共享密钥环境变量名（与执行端 BRIDGE_TOKEN 一致）")
	tokenFile := fs.String("token-file", "", "共享密钥文件（优先于 -token-env）：每轮验签前重读，跟住 token 轮换")
	maxConns := fs.Int("max-conns", relay.DefaultMaxConns, "每个后端端口的并发连接上限，超出回 503")
	var specs backendList
	fs.Var(&specs, "backend", "后端 name=:port，可重复；shim 把对应 url 指向该端口")
	fs.Parse(normalizeBoolFlags(args))

	if len(specs) == 0 {
		log.Fatalf("至少需要一个 -backend name=:port（否则无后端可挂载）")
	}
	var src func() string
	if *tokenFile != "" {
		src = relay.TokenSourceFromFile(*tokenFile)
	} else {
		v := os.Getenv(*tokenEnv)
		if v == "" {
			log.Fatalf("环境变量 %s 为空：拒绝在无密钥状态下启动", *tokenEnv)
		}
		src = func() string { return v }
	}
	token := src()
	if token == "" {
		log.Fatalf("密钥为空（token-file=%q token-env=%s）：拒绝在无密钥状态下启动", *tokenFile, *tokenEnv)
	}
	if len(token) < 24 {
		log.Fatalf("密钥长度 %d 过短，至少 24 字符", len(token))
	}

	names := make([]string, 0, len(specs))
	for _, s := range specs {
		names = append(names, s.Name)
	}
	rs := relay.New(relay.Config{Token: token, TokenSource: src, Backends: names, MaxConns: *maxConns})

	// 先把所有端口占住再对外服务：任何一个起不来都应该整体失败，而不是带病运行。
	regLn, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatalf("register listen: %v", err)
	}
	var backendLns []net.Listener
	for _, s := range specs {
		ln, err := net.Listen("tcp", s.Addr)
		if err != nil {
			log.Fatalf("backend %s listen %s: %v", s.Name, s.Addr, err)
		}
		backendLns = append(backendLns, ln)
		log.Printf("relay backend %s -> %s", s.Name, ln.Addr())
		go rs.ServeBackend(ln, s.Name)
	}

	regSrv := &http.Server{Handler: rs.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		log.Printf("relay register listening on %s", regLn.Addr())
		if err := regSrv.Serve(regLn); err != nil && err != http.ErrServerClosed {
			log.Fatalf("register serve: %v", err)
		}
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	log.Printf("relay shutting down...")
	for _, ln := range backendLns {
		ln.Close()
	}
	rs.Close() // 断开所有隧道：挂起的请求立即失败，执行端随即进入重连
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = regSrv.Shutdown(ctx)
}
