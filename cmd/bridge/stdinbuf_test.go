package main

import (
	"bytes"
	"io"
	"strings"
	"testing"
	"time"
)

// TestStdinBufferKeepsEarlyInput 覆盖「新会话第一条 prompt 早于 WS 就绪」：
// 读协程先跑、消费方后到，数据必须一字不差且顺序不变。
func TestStdinBufferKeepsEarlyInput(t *testing.T) {
	payload := strings.Repeat("0123456789abcdef", 4096) // 64KB，正好是管道容量量级
	b := newStdinBuffer(8 << 20)
	go b.readFrom(strings.NewReader(payload))

	// 模拟「还在唤醒/推目录」：消费方晚到 300ms。
	time.Sleep(300 * time.Millisecond)

	var got bytes.Buffer
	for {
		chunk, ok := b.next()
		if !ok {
			break
		}
		got.Write(chunk)
	}
	if got.String() != payload {
		t.Fatalf("缓冲丢数据：收到 %d 字节，期望 %d", got.Len(), len(payload))
	}
}

// TestStdinBufferBlocksWhenFull 保证上限真的生效：超出上限后读协程停下，
// 不会把内存吃光；消费之后又能继续。
func TestStdinBufferBlocksWhenFull(t *testing.T) {
	b := newStdinBuffer(8)
	src := io.MultiReader(strings.NewReader("abcdefgh"), strings.NewReader("IJKLMNOP"))
	go b.readFrom(src)

	// 读协程最多再读一块（8 字节）就会被 max 卡住；第一块已经进缓冲。
	time.Sleep(100 * time.Millisecond)
	chunk, ok := b.next()
	if !ok || len(chunk) == 0 {
		t.Fatal("第一块应该已经就绪")
	}
	if len(chunk) > 8 {
		t.Fatalf("缓冲没守住上限：%d", len(chunk))
	}
	// 消费掉之后必须还能继续拿到后面的数据。
	rest := []byte{}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && len(rest) < 8 {
		c, ok := b.next()
		if !ok {
			break
		}
		rest = append(rest, c...)
	}
	if len(rest) == 0 {
		t.Fatal("消费后读协程没有被唤醒")
	}
}
