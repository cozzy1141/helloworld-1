// Package accesskey implements access-key generation, link masking, and a
// draining/limited key pool (reuse-5-accesskey). The limit counts
// active+waiting; draining stops new keys while existing ones complete.
package accesskey

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"time"
)

// GenerateKey returns prefix + 43 URL-safe chars from 32 random bytes.
func GenerateKey(prefix string) (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return prefix + base64.RawURLEncoding.EncodeToString(b), nil
}

const (
	maskKeep      = 4
	maskThreshold = 3 * maskKeep
)

func maskToken(s string) string {
	if len(s) <= maskThreshold {
		return s
	}
	return s[:maskKeep] + "***" + s[len(s)-maskKeep:]
}

func maskAll(vs []string) {
	for i, v := range vs {
		vs[i] = maskToken(v)
	}
}

// MaskLink masks long key-like query values and path segments, keeping at
// most the first 4 and last 4 characters and the host/path structure.
func MaskLink(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return "***"
	}
	parts := strings.Split(u.Path, "/")
	maskAll(parts)
	u.Path = strings.Join(parts, "/")
	q := u.Query()
	for k, vs := range q {
		maskAll(vs)
		q[k] = vs
	}
	u.RawQuery = q.Encode()
	return strings.ReplaceAll(u.String(), "%2A", "*")
}

// CheckLimit reports whether a new admission is allowed: active+waiting
// must stay below limit.
func CheckLimit(active, waiting, limit int) bool {
	return limit > 0 && active+waiting < limit
}

// KeyPool issues keys up to a limit that counts waiting admissions.
type KeyPool struct {
	mu       sync.Mutex
	limit    int
	prefix   string
	ttl      time.Duration
	hasTTL   bool
	draining bool
	active   map[string]time.Time // key -> expiry (zero = no expiry)
	now      func() time.Time
}

// NewKeyPool creates a pool; ttl<=0 with hasTTL means keys expire at once.
func NewKeyPool(limit int, prefix string, ttl time.Duration, hasTTL bool) *KeyPool {
	if prefix == "" {
		prefix = "sk-"
	}
	return &KeyPool{limit: limit, prefix: prefix, ttl: ttl, hasTTL: hasTTL,
		active: map[string]time.Time{}, now: time.Now}
}

// Acquire issues a key if not draining and active+waiting < limit.
func (p *KeyPool) Acquire(waiting int) (string, bool) {
	return p.acquire(waiting, p.ttl, p.hasTTL)
}

// AcquireTTL issues a key with an explicit TTL (<=0 = already expired).
func (p *KeyPool) AcquireTTL(waiting int, ttl time.Duration) (string, bool) {
	return p.acquire(waiting, ttl, true)
}

func (p *KeyPool) acquire(waiting int, ttl time.Duration, hasTTL bool) (string, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.draining || !CheckLimit(len(p.active), waiting, p.limit) {
		return "", false
	}
	key, err := GenerateKey(p.prefix)
	if err != nil {
		return "", false
	}
	var expiry time.Time
	if hasTTL {
		expiry = p.now().Add(ttl)
	}
	p.active[key] = expiry
	return key, true
}

// Release returns a slot; releasing an unknown/already-released key is a
// no-op and never inflates the quota. Works while draining.
func (p *KeyPool) Release(key string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, ok := p.active[key]; !ok {
		return false
	}
	delete(p.active, key)
	return true
}

// Drain stops issuing new keys; existing keys can still complete/release.
func (p *KeyPool) Drain() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.draining = true
}

// Validate reports whether key is known and unexpired.
func (p *KeyPool) Validate(key string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	expiry, ok := p.active[key]
	if !ok {
		return false
	}
	return expiry.IsZero() || p.now().Before(expiry)
}

// Smoke exercises generate -> mask -> acquire/drain/release.
func Smoke() error {
	pool := NewKeyPool(2, "sk-test-", 0, false)
	key, ok := pool.Acquire(0)
	if !ok || !pool.Validate(key) {
		return fmt.Errorf("accesskey smoke: acquire/validate failed")
	}
	if masked := MaskLink("https://example.invalid/v1?key=" + key); strings.Contains(masked, key) {
		return fmt.Errorf("accesskey smoke: mask leaked key")
	}
	pool.Drain()
	if _, ok := pool.Acquire(0); ok {
		return fmt.Errorf("accesskey smoke: drain still issues")
	}
	if !pool.Release(key) {
		return fmt.Errorf("accesskey smoke: release after drain failed")
	}
	return nil
}
