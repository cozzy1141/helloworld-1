package tunnel

import "net"

// Listener 把一条反向隧道上的逻辑流暴露成 net.Listener，
// 从而可以直接喂给 http.Server.Serve —— 这样执行端 FIFO 复用已有的
// HTTP/WebSocket/HMAC 处理逻辑，无需为反向模式重写任何 handler。
type Listener struct {
	mux    *Mux
	addr   net.Addr
	closed chan struct{}
}

// NewListener 基于 mux 创建一个 listener。传入的 addr 仅用于日志展示。
func NewListener(mux *Mux, addr string) *Listener {
	return &Listener{mux: mux, addr: tunnelAddr(addr), closed: make(chan struct{})}
}

func (l *Listener) Accept() (net.Conn, error) {
	select {
	case <-l.closed:
		return nil, net.ErrClosed
	default:
	}
	// mux.Accept 阻塞直到有新流或隧道关闭；用短轮询检查 closed。
	type res struct {
		s   *Stream
		err error
	}
	ch := make(chan res, 1)
	go func() {
		s, err := l.mux.Accept()
		ch <- res{s, err}
	}()
	select {
	case r := <-ch:
		return r.s, r.err
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *Listener) Close() error {
	select {
	case <-l.closed:
	default:
		close(l.closed)
	}
	return nil
}

func (l *Listener) Addr() net.Addr { return l.addr }

// 保证接口在编译期成立。
var _ net.Listener = (*Listener)(nil)
var _ net.Conn = (*Stream)(nil)
