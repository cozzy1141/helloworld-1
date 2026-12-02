package sessionclient

// HIB-WAKE-FIX：跨进程 ResumeFrom 的握手语义。
//
// 两条用例锁死“挂起唤醒只能 attach、不能静默新建”：
//   - 持久凭据（SessionID+ResumeToken）必须出现在首帧 Hello，且不带
//     create CommandID；成功后 Welcome.Resumed=true；
//   - 凭据过期/会话销毁时，服务端的 unknown_session 必须收敛成
//     resume_expired，客户端不得改用 create 再拨一次。

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/proto"
)

func wsURLOf(srv *httptest.Server) string {
	return "ws" + strings.TrimPrefix(srv.URL, "http")
}

func TestPumpResumeFromCarriesPersistedCredentials(t *testing.T) {
	up := websocket.Upgrader{}
	hellos := make(chan proto.Hello, 4)
	stdinData := make(chan string, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		_, data, err := ws.ReadMessage()
		if err != nil {
			return
		}
		f, err := proto.Parse(data)
		if err != nil || f.Type != proto.TypeHello {
			return
		}
		hello, err := proto.ParseHello(f.Data)
		if err != nil {
			return
		}
		hellos <- hello
		_ = ws.WriteMessage(websocket.BinaryMessage, proto.WelcomeFrame(proto.Welcome{
			SessionID: hello.SessionID, ResumeToken: hello.ResumeToken,
			Resumed: true, Protocol: proto.ProtocolVersion, Head: 41, StdinOff: 500,
		}))
		for {
			_, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			fr, _ := proto.Parse(data)
			if fr.Type == proto.TypeStdin {
				stdinData <- string(fr.Data)
			}
			if fr.Type == proto.TypeCtrl {
				_ = ws.WriteMessage(websocket.BinaryMessage, proto.ExitFrame(0))
				return
			}
		}
	}))
	defer srv.Close()

	in := NewInput(1 << 20)
	go in.Feed(strings.NewReader("NEW\n")) // 跨进程新输入，接在旧 stdin 偏移之后
	var out syncBuf
	res := Run(context.Background(), Config{
		Dial: func(ctx context.Context) (*websocket.Conn, error) {
			c, _, err := websocket.DefaultDialer.Dial(wsURLOf(srv), nil)
			return c, err
		},
		Resume: true, Input: in, Stdout: &out,
		ResumeFrom: &ResumeState{SessionID: "exec-1", ResumeToken: "tok-1", LastSeen: 17},
		BaseDelay:  5 * time.Millisecond, MaxDelay: 20 * time.Millisecond,
	})
	if !res.Exited || res.Code != 0 {
		t.Fatalf("attach 后正常退出失败：%+v", res)
	}
	select {
	case got := <-stdinData:
		if got != "NEW\n" {
			t.Fatalf("attach 后新输入应从旧 stdin 偏移续发，实际 %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("执行端没收到新输入（stdin 偏移没有 rebase）")
	}
	select {
	case h := <-hellos:
		if h.SessionID != "exec-1" || h.ResumeToken != "tok-1" {
			t.Fatalf("首帧应带持久凭据 exec-1/tok-1，实际 %+v", h)
		}
		if h.CommandID != "" {
			t.Fatalf("恢复连接不能带 create CommandID，实际 %q", h.CommandID)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("服务端没收到 Hello")
	}
}

func TestPumpResumeFromUnknownSessionFailsExplicitly(t *testing.T) {
	up := websocket.Upgrader{}
	var mu sync.Mutex
	dials := 0
	var lastHello proto.Hello
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		mu.Lock()
		dials++
		mu.Unlock()
		_, data, err := ws.ReadMessage()
		if err != nil {
			return
		}
		f, _ := proto.Parse(data)
		hello, _ := proto.ParseHello(f.Data)
		mu.Lock()
		lastHello = hello
		mu.Unlock()
		_ = ws.WriteMessage(websocket.BinaryMessage, proto.WelcomeFrame(proto.Welcome{
			Resync: true, Reason: "unknown_session", Protocol: proto.ProtocolVersion,
		}))
	}))
	defer srv.Close()

	in := NewInput(1 << 20)
	go in.Feed(strings.NewReader(""))
	var out syncBuf
	res := Run(context.Background(), Config{
		Dial: func(ctx context.Context) (*websocket.Conn, error) {
			c, _, err := websocket.DefaultDialer.Dial(wsURLOf(srv), nil)
			return c, err
		},
		Resume: true, Input: in, Stdout: &out, Stderr: io.Discard,
		ResumeFrom: &ResumeState{SessionID: "exec-dead", ResumeToken: "tok-dead"},
		BaseDelay:  5 * time.Millisecond, MaxDelay: 20 * time.Millisecond,
	})
	if res.Exited {
		t.Fatalf("会话销毁应显式失败，不能返回“成功”：%+v", res)
	}
	if res.ErrorCode != "resume_expired" {
		t.Fatalf("错误码应为 resume_expired，实际 %+v reason=%s", res, res.Reason)
	}
	mu.Lock()
	n := dials
	h := lastHello
	mu.Unlock()
	if n != 1 {
		t.Fatalf("凭据被拒后不得再拨一次新建会话，实际 dial=%d", n)
	}
	if h.SessionID != "exec-dead" || h.ResumeToken != "tok-dead" || h.CommandID != "" {
		t.Fatalf("拒绝路径仍应只发 attach Hello，实际 %+v", h)
	}
}
