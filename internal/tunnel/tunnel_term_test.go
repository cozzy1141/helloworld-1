package tunnel

import (
	"testing"
	"time"
)

// 流终止原因必须可区分（RELAY-STREAMDROP-1808）：对端正常 RST、本端溢出、
// 整条隧道关闭过去全塌成 closed=true，上层无法分类、真缺陷被误抑制。
// 这里逐条锁定主要路径的原因。
func TestStreamTermReasons(t *testing.T) {
	opt := Options{V2: true, PingInterval: time.Hour}

	t.Run("remote-rst", func(t *testing.T) {
		opener, acceptor := muxPair(t, opt)
		s, err := opener.Open()
		if err != nil {
			t.Fatal(err)
		}
		peerCh := make(chan *Stream, 1)
		go func() {
			p, err := acceptor.Accept()
			if err == nil {
				peerCh <- p
			}
		}()
		var peer *Stream
		select {
		case peer = <-peerCh:
		case <-time.After(2 * time.Second):
			t.Fatal("对端未接受流")
		}
		// 对端 Close 发 RST（执行端 http.Server handler 结束关流即此路）。
		peer.Close()
		eventually(t, 2*time.Second, "本端流收到远端 RST 原因", func() bool {
			return s.DoneReason() == TermRemoteRST
		})
	})

	t.Run("tunnel-closed", func(t *testing.T) {
		opener, _ := muxPair(t, opt)
		s, err := opener.Open()
		if err != nil {
			t.Fatal(err)
		}
		opener.Close()
		eventually(t, 2*time.Second, "隧道关闭带走流的原因", func() bool {
			return s.DoneReason() == TermTunnelClosed
		})
	})

	t.Run("local-abort", func(t *testing.T) {
		opener, _ := muxPair(t, opt)
		s, err := opener.Open()
		if err != nil {
			t.Fatal(err)
		}
		s.Close()
		if got := s.DoneReason(); got != TermLocalAbort {
			t.Fatalf("本端 Close 原因 = %q，want %q", got, TermLocalAbort)
		}
	})

	t.Run("remote-eof-not-terminated", func(t *testing.T) {
		opener, acceptor := muxPair(t, opt)
		s, err := opener.Open()
		if err != nil {
			t.Fatal(err)
		}
		peerCh := make(chan *Stream, 1)
		go func() {
			p, err := acceptor.Accept()
			if err == nil {
				peerCh <- p
			}
		}()
		var peer *Stream
		select {
		case peer = <-peerCh:
		case <-time.After(2 * time.Second):
			t.Fatal("对端未接受流")
		}
		if err := peer.CloseWrite(); err != nil {
			t.Fatal(err)
		}
		eventually(t, 2*time.Second, "本端看到对端 EOF 且未终止", func() bool {
			return s.RemoteEOF() && s.DoneReason() == TermNone
		})
	})

	t.Run("local-overflow", func(t *testing.T) {
		small := Options{V2: true, Window: 1024, PingInterval: time.Hour}
		opener, acceptor := muxPair(t, small)
		if _, err := opener.Open(); err != nil {
			t.Fatal(err)
		}
		peer, err := acceptor.Accept()
		if err != nil {
			t.Fatal(err)
		}
		// 模拟对端无视流控把超过窗口+一帧的数据塞进本端缓冲：本端应以
		// local-overflow 复位，而不是与正常 RST 混为一谈。
		peer.push(make([]byte, 1024+MaxPayload+1))
		eventually(t, 2*time.Second, "溢出流原因 local-overflow", func() bool {
			return peer.DoneReason() == TermLocalOverflow
		})
	})
}
