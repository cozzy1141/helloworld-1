package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/proto"
)

// handleSession 建立一条双工 stdio 会话（pi agent 走这里）。
//
// 生命周期约定：
//   - 客户端断开 -> 杀整个进程组（否则 pi 会变成孤儿常驻吃内存）
//   - 子进程退出 -> 发 exit 帧后正常关闭
//   - 任一侧写失败 -> 立即收敛，不做重连（重连由上层 shim 决定）
func (s *Server) handleSession(w http.ResponseWriter, r *http.Request) {
	if !s.cfg.AllowSession {
		http.Error(w, "sessions disabled", http.StatusForbidden)
		return
	}
	q := r.URL.Query()
	cwd, err := s.resolvePath(q.Get("cwd"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
		http.Error(w, "cwd not a directory", http.StatusBadRequest)
		return
	}
	argv := q["arg"]
	if len(argv) == 0 {
		http.Error(w, "arg required", http.StatusBadRequest)
		return
	}

	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return // Upgrade 已写好响应
	}
	defer conn.Close()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	if err := s.acquire(ctx); err != nil {
		writeAndClose(conn, websocket.CloseTryAgainLater, "busy")
		return
	}
	defer s.release()

	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = cwd
	cmd.Env = buildEnv(nil)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		writeAndClose(conn, websocket.CloseInternalServerErr, err.Error())
		return
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		writeAndClose(conn, websocket.CloseInternalServerErr, err.Error())
		return
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		writeAndClose(conn, websocket.CloseInternalServerErr, err.Error())
		return
	}
	if err := cmd.Start(); err != nil {
		writeAndClose(conn, websocket.CloseInternalServerErr, err.Error())
		return
	}

	// 写端单 goroutine：gorilla 不允许并发写。
	out := make(chan []byte, 256)
	closed := make(chan struct{})
	var closeOnce sync.Once
	shutdown := func() {
		closeOnce.Do(func() { close(closed) })
	}

	go func() {
		for {
			select {
			case b := <-out:
				conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
				if err := conn.WriteMessage(websocket.BinaryMessage, b); err != nil {
					shutdown()
					return
				}
			case <-closed:
				return
			}
		}
	}()

	send := func(b []byte) bool {
		select {
		case out <- b:
			return true
		case <-closed:
			return false
		case <-time.After(10 * time.Second):
			// 客户端长期不读（背压），直接判死，避免内存无限堆积。
			shutdown()
			return false
		}
	}

	send(proto.MetaFrame(proto.Meta{
		PID:     cmd.Process.Pid,
		Backend: s.cfg.Name,
		Cwd:     cwd,
		Argv:    argv,
	}))

	var pumps sync.WaitGroup
	pumps.Add(2)
	pump := func(r io.Reader, kind byte) {
		defer pumps.Done()
		buf := make([]byte, 32<<10)
		for {
			n, err := r.Read(buf)
			if n > 0 {
				if !send(proto.New(kind, buf[:n])) {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}
	go pump(stdout, proto.TypeStdout)
	go pump(stderr, proto.TypeStderr)

	// 客户端 -> 子进程
	go func() {
		for {
			mt, data, err := conn.ReadMessage()
			if err != nil {
				shutdown()
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
				return
			}
			if mt != websocket.BinaryMessage {
				continue
			}
			f, err := proto.Parse(data)
			if err != nil {
				continue
			}
			switch f.Type {
			case proto.TypeStdin:
				if _, err := stdin.Write(f.Data); err != nil {
					return
				}
			case proto.TypeCtrl:
				var c proto.Ctrl
				if json.Unmarshal(f.Data, &c) != nil {
					continue
				}
				if c.EOF {
					stdin.Close()
					continue
				}
				if c.Signal != "" {
					if sig := signalByName(c.Signal); sig > 0 {
						_ = syscall.Kill(-cmd.Process.Pid, sig)
					}
				}
			}
		}
	}()

	waitErr := cmd.Wait()
	stdin.Close()
	pumps.Wait()

	code := exitCode(waitErr)
	send(proto.ExitFrame(code))
	// 留一点时间把 exit 帧刷出去，再关闭。
	time.Sleep(50 * time.Millisecond)
	shutdown()
	conn.WriteControl(websocket.CloseMessage,
		websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
		time.Now().Add(time.Second))
	logf("session end backend=%s pid=%d code=%d cwd=%s", s.cfg.Name, cmd.Process.Pid, code, cwd)
}

func writeAndClose(conn *websocket.Conn, code int, msg string) {
	conn.WriteControl(websocket.CloseMessage,
		websocket.FormatCloseMessage(code, msg), time.Now().Add(time.Second))
}

func signalByName(name string) syscall.Signal {
	switch name {
	case "TERM", "SIGTERM":
		return syscall.SIGTERM
	case "INT", "SIGINT":
		return syscall.SIGINT
	case "KILL", "SIGKILL":
		return syscall.SIGKILL
	case "HUP", "SIGHUP":
		return syscall.SIGHUP
	}
	return 0
}
