// Package auth 提供 HMAC 请求签名与恒定时间比较。
//
// 为什么不用单纯的 Bearer：token 会在每个请求的明文头里反复出现，
// 一旦某个中间层（反向代理日志、HF 的请求日志）记录了头，就等于泄露。
// 因此实际校验的是 HMAC(token, ts|method|path|bodyhash)，
// token 本身从不离开两端内存。时间窗 300 秒用于抵御重放。
package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"strconv"
	"time"
)

// MaxSkew 允许的时钟偏差。
const MaxSkew = 300 * time.Second

// Header 名称集中定义，避免客户端/服务端拼写漂移。
const (
	HeaderAuth = "Authorization"
	HeaderTs   = "X-Bridge-Ts"
	HeaderSig  = "X-Bridge-Sig"
)

// ErrNoToken / ErrSkew / ErrSig 便于上层区分失败原因（不要回显给调用方）。
var (
	ErrNoToken = errors.New("auth: no token")
	ErrSkew    = errors.New("auth: timestamp out of window")
	ErrSig     = errors.New("auth: bad signature")
)

// BodyHash 返回 body 的 sha256 十六进制摘要。
func BodyHash(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// Sign 计算签名。
func Sign(token, ts, method, path, bodyHash string) string {
	mac := hmac.New(sha256.New, []byte(token))
	mac.Write([]byte(ts))
	mac.Write([]byte{'\n'})
	mac.Write([]byte(method))
	mac.Write([]byte{'\n'})
	mac.Write([]byte(path))
	mac.Write([]byte{'\n'})
	mac.Write([]byte(bodyHash))
	return hex.EncodeToString(mac.Sum(nil))
}

// Verify 校验签名与时间窗。
func Verify(token, ts, method, path, bodyHash, sig string, now time.Time) error {
	if token == "" {
		return ErrNoToken
	}
	sec, err := strconv.ParseInt(ts, 10, 64)
	if err != nil {
		return ErrSkew
	}
	d := now.Sub(time.Unix(sec, 0))
	if d < 0 {
		d = -d
	}
	if d > MaxSkew {
		return ErrSkew
	}
	want := Sign(token, ts, method, path, bodyHash)
	if subtle.ConstantTimeCompare([]byte(want), []byte(sig)) != 1 {
		return ErrSig
	}
	return nil
}

// TokenEqual 恒定时间比较两个字符串，避免计时侧信道。
func TokenEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
