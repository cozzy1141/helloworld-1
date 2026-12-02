package relay

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/auth"
	"github.com/stickland1101/bridge/internal/tunnel"
)

// Dial 是执行端一侧的注册：连上 relay、完成 HMAC 握手并协商隧道版本，
// 返回可以 Accept 流的 Mux。
//
// 握手里声明 mux=2；只有 relay 在应答里回了 mux=2 才启用 v2 帧。
// 旧 relay 不认识这个字段，应答里就没有，隧道自动以 v1 兼容模式运行。
func Dial(ctx context.Context, registerURL, name, token string, opt tunnel.Options) (*tunnel.Mux, error) {
	return DialWithLease(ctx, registerURL, name, token, "", opt)
}

// DialWithLease 与 Dial 相同，但多带一个租约标识 lease。colab 执行端把它由
// bootstrap 注入（BRIDGE_LEASE_ID / -lease-id），relay 的 colab 组据此校验
// 注册是否对应一条活跃租约。lease 为空时行为与 Dial 完全一致（旧执行端兼容）。
func DialWithLease(ctx context.Context, registerURL, name, token, lease string, opt tunnel.Options) (*tunnel.Mux, error) {
	d := websocket.Dialer{
		HandshakeTimeout: 15 * time.Second,
		ReadBufferSize:   32 << 10,
		WriteBufferSize:  32 << 10,
	}
	ws, resp, err := d.DialContext(ctx, registerURL, nil)
	if err != nil {
		if resp != nil {
			return nil, fmt.Errorf("dial %s: %w (http %d)", registerURL, err, resp.StatusCode)
		}
		return nil, err
	}

	ts := strconv.FormatInt(time.Now().Unix(), 10)
	nonce, err := auth.NewNonce()
	if err != nil {
		ws.Close()
		return nil, fmt.Errorf("generate nonce: %w", err)
	}
	msg, _ := json.Marshal(registerMsg{
		Name: name, TS: ts, Nonce: nonce,
		Sig:   auth.Sign(token, ts, nonce, "REGISTER", name, "", ""),
		Mux:   2,
		Lease: lease,
	})
	_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if err := ws.WriteMessage(websocket.TextMessage, msg); err != nil {
		ws.Close()
		return nil, fmt.Errorf("send register: %w", err)
	}

	// relay 接受则回一行以 OK 开头的文本；拒绝则直接断开。
	_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
	mt, data, err := ws.ReadMessage()
	if err != nil {
		ws.Close()
		return nil, fmt.Errorf("wait register ack: %w", err)
	}
	ack := string(data)
	if mt != websocket.TextMessage || !strings.HasPrefix(ack, "OK") {
		ws.Close()
		if len(ack) > 200 {
			ack = ack[:200] + "..."
		}
		return nil, fmt.Errorf("register rejected: %s", ack)
	}
	_ = ws.SetReadDeadline(time.Time{})
	_ = ws.SetWriteDeadline(time.Time{})

	opt.V2 = false
	for _, f := range strings.Fields(ack) {
		if f == "mux=2" {
			opt.V2 = true
		}
	}
	return tunnel.NewWithOptions(ws, true, opt), nil // 执行端侧 Accept 流
}
