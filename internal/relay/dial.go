package relay

import (
	"context"
	"encoding/json"
	"errors"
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

// Identity 是阶段 3 的注册身份。RunID 对应 frp 的 runID：同一实例重连才
// 能顶替同名隧道；IDKey 对应 NATS 的幂等键：2 分钟内同键请求被去重为空操作。
// 两者都为空时走 legacy 注册语义，老执行端零改动。
type Identity struct {
	RunID string
	IDKey string
}

// ErrRegisterNoop 表示 relay 判定“健康隧道已由本实例持有，注册是无操作”
// （或命中幂等键去重）。调用方应保留现有隧道，不要为这条 WS 建新的 listener。
var ErrRegisterNoop = errors.New("register noop: healthy tunnel already registered")

// DialWithLease 与 Dial 相同，但多带一个租约标识 lease。colab 执行端把它由
// bootstrap 注入（BRIDGE_LEASE_ID / -lease-id），relay 的 colab 组据此校验
// 注册是否对应一条活跃租约。lease 为空时行为与 Dial 完全一致（旧执行端兼容）。
func DialWithLease(ctx context.Context, registerURL, name, token, lease string, opt tunnel.Options) (*tunnel.Mux, error) {
	return dial(ctx, registerURL, name, token, lease, Identity{}, opt)
}

// DialWithIdentity 带实例身份与幂等键注册。老 relay 会忽略新增字段，因此
// 滚动升级期间与 DialWithLease 完全兼容（只是没有 fencing/去重保护）。
func DialWithIdentity(ctx context.Context, registerURL, name, token, lease string, id Identity, opt tunnel.Options) (*tunnel.Mux, error) {
	return dial(ctx, registerURL, name, token, lease, id, opt)
}

func dial(ctx context.Context, registerURL, name, token, lease string, id Identity, opt tunnel.Options) (*tunnel.Mux, error) {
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
		RunID: id.RunID,
		IDKey: id.IDKey,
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
	noop := false
	for _, f := range strings.Fields(ack) {
		switch {
		case f == "mux=2":
			opt.V2 = true
		case f == "noop=1" || f == "dedupe=1":
			noop = true
		}
	}
	if noop {
		// 健康隧道无操作 / 幂等键命中：relay 已关闭这条 WS，不能把它当隧道用。
		ws.Close()
		return nil, fmt.Errorf("%w: %s", ErrRegisterNoop, ack)
	}
	return tunnel.NewWithOptions(ws, true, opt), nil // 执行端侧 Accept 流
}
