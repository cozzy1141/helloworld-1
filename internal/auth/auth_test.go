package auth

import (
	"testing"
	"time"
)

func TestSignVerifyRoundTrip(t *testing.T) {
	tok := "0123456789abcdef0123456789abcdef"
	now := time.Unix(1700000000, 0)
	ts := "1700000000"
	sig := Sign(tok, ts, "POST", "/v1/exec", "abc")
	if err := Verify(tok, ts, "POST", "/v1/exec", "abc", sig, now); err != nil {
		t.Fatalf("合法签名被拒: %v", err)
	}
}

func TestVerifyRejectsTamper(t *testing.T) {
	tok := "0123456789abcdef0123456789abcdef"
	now := time.Unix(1700000000, 0)
	ts := "1700000000"
	sig := Sign(tok, ts, "POST", "/v1/exec", "abc")

	cases := []struct{ name, method, path, body string }{
		{"改方法", "GET", "/v1/exec", "abc"},
		{"改路径", "POST", "/v1/session", "abc"},
		{"改body", "POST", "/v1/exec", "abd"},
	}
	for _, c := range cases {
		if err := Verify(tok, ts, c.method, c.path, c.body, sig, now); err == nil {
			t.Fatalf("%s 应被拒绝", c.name)
		}
	}
	if err := Verify("other-token-xxxxxxxxxxxxxxxxx", ts, "POST", "/v1/exec", "abc", sig, now); err == nil {
		t.Fatal("错误 token 应被拒绝")
	}
}

func TestVerifyRejectsReplay(t *testing.T) {
	tok := "0123456789abcdef0123456789abcdef"
	ts := "1700000000"
	sig := Sign(tok, ts, "GET", "/v1/health", "")
	// 超出 300 秒窗口即为重放
	late := time.Unix(1700000000+301, 0)
	if err := Verify(tok, ts, "GET", "/v1/health", "", sig, late); err != ErrSkew {
		t.Fatalf("过期时间戳应返回 ErrSkew, got %v", err)
	}
}

func TestEmptyTokenRejected(t *testing.T) {
	if err := Verify("", "1", "GET", "/", "", "x", time.Now()); err != ErrNoToken {
		t.Fatalf("空 token 应被拒绝, got %v", err)
	}
}
