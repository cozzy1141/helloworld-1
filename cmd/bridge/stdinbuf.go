package main

import (
	"io"
	"sync"
)

// stdinBuffer 缓存会话建立之前就已经到达的 stdin。
//
// 为什么需要：shim 不是立刻就能连上执行端的（唤醒容器、推目录、同步会话文件
// 都可能耗几十秒），而 codeg 在新会话里几乎马上写第一条 prompt。没人读 stdin
// 时内核管道只有 64KB，写满就阻塞，用户侧表现为「消息发不出去」。
//
// 缓冲有上限：超过 max 后读协程自己阻塞（对端该阻塞还是阻塞），
// 保证内存不会被一条失控的输入撑爆。
type stdinBuffer struct {
	mu   sync.Mutex
	cond *sync.Cond
	buf  []byte
	eof  bool
	max  int
}

func newStdinBuffer(max int) *stdinBuffer {
	if max <= 0 {
		max = 8 << 20
	}
	b := &stdinBuffer{max: max}
	b.cond = sync.NewCond(&b.mu)
	return b
}

// readFrom 持续把 r 的内容收进缓冲，直到 EOF。读完置 eof 并唤醒等待者。
func (b *stdinBuffer) readFrom(r io.Reader) {
	tmp := make([]byte, 32<<10)
	for {
		b.mu.Lock()
		for len(b.buf) >= b.max {
			b.cond.Wait()
		}
		b.mu.Unlock()

		n, err := r.Read(tmp)
		if n > 0 {
			b.mu.Lock()
			b.buf = append(b.buf, tmp[:n]...)
			b.cond.Broadcast()
			b.mu.Unlock()
		}
		if err != nil {
			b.mu.Lock()
			b.eof = true
			b.cond.Broadcast()
			b.mu.Unlock()
			return
		}
	}
}

// next 取走一块数据；ok=false 表示输入已经结束且缓冲已取空。
func (b *stdinBuffer) next() (chunk []byte, ok bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for len(b.buf) == 0 && !b.eof {
		b.cond.Wait()
	}
	if len(b.buf) == 0 {
		return nil, false
	}
	n := len(b.buf)
	if n > 32<<10 {
		n = 32 << 10
	}
	chunk = append([]byte(nil), b.buf[:n]...)
	b.buf = append(b.buf[:0], b.buf[n:]...)
	b.cond.Broadcast() // 唤醒可能被 max 卡住的读协程
	return chunk, true
}
