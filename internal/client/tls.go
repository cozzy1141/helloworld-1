package client

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"fmt"
	"strings"
)

// pinTLSConfig 返回只信任指定证书指纹的 TLS 配置。
//
// 为什么用指纹钉扎而不是 CA：执行端是自建/自签的，没有域名也不走公共 CA。
// 钉扎既能防中间人，又不必维护 CA 链；代价是换证书时要同步更新配置。
func pinTLSConfig(pin string) *tls.Config {
	want := normalizePin(pin)
	return &tls.Config{
		// 校验完全交给下面的指纹比对，不依赖系统 CA。
		InsecureSkipVerify: true,
		MinVersion:         tls.VersionTLS12,
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			if len(rawCerts) == 0 {
				return fmt.Errorf("tls: 对端未提供证书")
			}
			sum := sha256.Sum256(rawCerts[0])
			got := hex.EncodeToString(sum[:])
			if got != want {
				return fmt.Errorf("tls: 证书指纹不匹配 got=%s want=%s", got, want)
			}
			return nil
		},
	}
}

// normalizePin 兼容 "sha256:AA:BB:.." 与纯十六进制两种写法。
func normalizePin(p string) string {
	p = strings.TrimSpace(strings.ToLower(p))
	p = strings.TrimPrefix(p, "sha256:")
	p = strings.ReplaceAll(p, ":", "")
	return p
}
