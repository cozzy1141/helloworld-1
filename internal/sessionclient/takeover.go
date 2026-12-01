package sessionclient

// 跨租约迁移的“会话接管”通道（ROOTFIX-L3）。
//
// 背景：acp-remote 是 codeg 与远端 pi-acp 之间的透明字节代理。执行端租约
// 被回收后，pi 进程与 pi-acp 都没了，但 codeg 侧还是同一条 ACP 会话；要让
// 它继续跑，只能把会话文件搬到新租约，在新 adapter 上重建同一条 ACP 会话：
//
//	initialize            -> 新 adapter 就绪（响应丢弃，codeg 已经 initialize 过）
//	session/load {sid}    -> pi 用推过去的会话文件恢复（响应与回放全部丢弃，
//	                         codeg 的 transcript 里已经有这些消息）
//
// 之后接管结束，pump 继续把 codeg 的新请求转发给新 adapter，把它的输出转给
// codeg——对 codeg 来说仍是同一条 ACP 会话，trace/external_id 都不变。
//
// 本文件只提供同步读写通道；具体发什么报文由调用方（acp-remote）决定。

import (
	"errors"
	"fmt"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/proto"
)

// takeoverTimeout 是单次读等待上限（迁移总预算由调用方控制）。
const takeoverTimeout = 30 * time.Second

// takeoverIO 实现 TakeoverIO。
type takeoverIO struct {
	p     *pump
	c     *conn
	ws    *websocket.Conn
	seq   bool // 对端是 seqMode（可恢复协议 >= 1）
	alive func()
}

// WriteLine 把一行 ACP 报文写进远端 stdin。
func (t *takeoverIO) WriteLine(p []byte) error {
	if len(p) == 0 {
		return nil
	}
	line := p
	if line[len(line)-1] != '\n' {
		line = append(append([]byte(nil), line...), '\n')
	}
	if err := t.c.write(proto.New(proto.TypeStdin, line)); err != nil {
		t.p.noteWriteErr(err)
		return err
	}
	t.p.sentOff += uint64(len(line))
	return nil
}

// ReadLine 读一行远端 stdout。
//
// 只返回 stdout/stderr 数据帧；心跳/ack/meta 等控制帧直接跳过。
// seqMode 下重复序号（重放帧）也会被跳过，保证接管期间不会读到旧帧。
func (t *takeoverIO) ReadLine(timeout time.Duration) ([]byte, error) {
	if timeout <= 0 {
		timeout = takeoverTimeout
	}
	if err := t.ws.SetReadDeadline(time.Now().Add(timeout)); err != nil {
		return nil, err
	}
	var pending uint64
	hasSeq := false
	for {
		_, data, err := t.ws.ReadMessage()
		if err != nil {
			return nil, err
		}
		if t.alive != nil {
			t.alive()
		}
		t.p.noteFrame()
		f, perr := proto.Parse(data)
		if perr != nil {
			continue
		}
		switch f.Type {
		case proto.TypeSeq:
			if s, ok := proto.ParseSeq(f.Data); ok {
				pending, hasSeq = s, true
			}
		case proto.TypeStdout, proto.TypeStderr:
			if t.seq && hasSeq {
				hasSeq = false
				if pending <= t.p.seen.Load() {
					continue // 重放帧：已经交付过
				}
				t.p.seen.Store(pending)
			}
			return append([]byte(nil), f.Data...), nil
		case proto.TypeExit:
			return nil, fmt.Errorf("remote exited during takeover: code=%d",
				exitCodeOrOne(f.Data))
		}
	}
}

func exitCodeOrOne(data []byte) int {
	if code, ok := proto.ParseExit(data); ok {
		return code
	}
	return 1
}

// runTakeover 在首条连接握手后执行一次接管。
//
// legacy 对端（旧执行端没有可恢复协议）不接管：它没有 Welcome/序号，
// 会话也无法在另一端重建，交给调用方按旧语义处置。
func (p *pump) runTakeover(c *conn, ws *websocket.Conn, seqMode bool, alive func()) error {
	if !seqMode {
		return errors.New("legacy executor does not support takeover")
	}
	if p.cfg.Takeover == nil {
		return nil
	}
	t := &takeoverIO{p: p, c: c, ws: ws, seq: seqMode, alive: alive}
	return p.cfg.Takeover(t)
}
