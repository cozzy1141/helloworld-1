package main

import (
	"context"
	"errors"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/stickland1101/bridge/internal/server"
)

func cmdServe(args []string) {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	listen := fs.String("listen", "", "监听地址（留空则取 $PORT，再退回 :7860）")
	name := fs.String("name", "bridge", "后端名")
	tokenEnv := fs.String("token-env", "BRIDGE_TOKEN", "存放共享密钥的环境变量名")
	roots := fs.String("roots", "/work,/tmp", "允许的 cwd 前缀，逗号分隔；空表示不限制")
	maxJobs := fs.Int("max-jobs", 4, "并发任务上限")
	timeout := fs.Duration("timeout", 15*time.Minute, "单任务默认超时")
	maxOut := fs.Int64("max-output", 8<<20, "单任务输出上限（字节）")
	session := fs.Bool("session", true, "允许长驻会话")
	readOnly := fs.Bool("read-only", false, "只读模式，拒绝执行与写入")
	tlsCert := fs.String("tls-cert", "", "证书路径（与 -tls-key 同时给出则启用 HTTPS）")
	tlsKey := fs.String("tls-key", "", "私钥路径")
	fs.Parse(args)

	token := os.Getenv(*tokenEnv)
	if token == "" {
		log.Fatalf("环境变量 %s 为空：拒绝在无密钥状态下启动（fail-closed）", *tokenEnv)
	}
	if len(token) < 24 {
		log.Fatalf("密钥长度 %d 过短，至少 24 字符", len(token))
	}

	var rootList []string
	for _, r := range strings.Split(*roots, ",") {
		if r = strings.TrimSpace(r); r != "" {
			rootList = append(rootList, r)
		}
	}

	// 托管平台（Render / Cloud Run / Koyeb）只给一个 $PORT，且必须绑 0.0.0.0。
	// 显式传 -listen 时以参数为准，保证已有部署脚本行为不变。
	addr := strings.TrimSpace(*listen)
	if addr == "" {
		if p := strings.TrimSpace(os.Getenv("PORT")); p != "" {
			addr = "0.0.0.0:" + p
		} else {
			addr = ":7860"
		}
	}

	cfg := server.Config{
		Listen:       addr,
		Name:         *name,
		Token:        token,
		AllowedRoots: rootList,
		MaxJobs:      *maxJobs,
		JobTimeout:   *timeout,
		MaxOutput:    *maxOut,
		AllowSession: *session,
		ReadOnly:     *readOnly,
	}
	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           server.New(cfg).Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		// 不设 WriteTimeout：会话是长连接，设了会被强制切断。
		IdleTimeout: 120 * time.Second,
		BaseContext: func(net.Listener) context.Context { return context.Background() },
	}

	useTLS := *tlsCert != "" && *tlsKey != ""
	go func() {
		log.Printf("bridge serve name=%s listen=%s tls=%v roots=%v session=%v read_only=%v",
			cfg.Name, cfg.Listen, useTLS, rootList, cfg.AllowSession, cfg.ReadOnly)
		var err error
		if useTLS {
			err = srv.ListenAndServeTLS(*tlsCert, *tlsKey)
		} else {
			err = srv.ListenAndServe()
		}
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("listen: %v", err)
		}
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	log.Printf("shutting down...")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
}
