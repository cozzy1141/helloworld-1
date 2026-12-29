package accesskey

import (
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestScenarios(t *testing.T) {
	seen := map[string]bool{}
	urlSafe := regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	for i := 0; i < 200; i++ {
		k, err := GenerateKey("sk-test-")
		if err != nil || seen[k] || !strings.HasPrefix(k, "sk-test-") {
			t.Fatalf("generate dup/err %v", err)
		}
		seen[k] = true
		body := strings.TrimPrefix(k, "sk-test-")
		if len(body) < 32 || !urlSafe.MatchString(body) {
			t.Fatalf("body too short/not url-safe len=%d", len(body))
		}
	}
	fake, _ := GenerateKey("sk-test-")
	for _, u := range []string{"https://example.invalid/v1?key=" + fake,
		"https://example.invalid/access/" + fake + "/callback"} {
		out := MaskLink(u)
		if strings.Contains(out, fake) || strings.Contains(out, fake[8:24]) ||
			!strings.Contains(out, "example.invalid") || !strings.Contains(out, "***") {
			t.Fatalf("mask leaked or lost structure: %s", out)
		}
	}
	pool := NewKeyPool(2, "sk-", 0, false)
	existing, ok := pool.Acquire(0)
	if !ok {
		t.Fatal("initial acquire failed")
	}
	pool.Drain()
	if _, ok := pool.Acquire(0); ok {
		t.Fatal("drain still issues")
	}
	if !pool.Release(existing) {
		t.Fatal("existing release after drain failed")
	}
	for _, c := range []struct {
		a, w, l int
		want    bool
	}{{1, 1, 2, false}, {0, 2, 2, false}, {2, 0, 2, false}, {1, 0, 2, true}, {0, 0, 1, true}} {
		if CheckLimit(c.a, c.w, c.l) != c.want {
			t.Fatalf("CheckLimit(%d,%d,%d) != %v", c.a, c.w, c.l, c.want)
		}
	}
	pool = NewKeyPool(2, "sk-", 0, false)
	if _, ok := pool.Acquire(0); !ok {
		t.Fatal("first acquire failed")
	}
	if _, ok := pool.Acquire(1); ok {
		t.Fatal("waiting not counted")
	}
	pool = NewKeyPool(1, "sk-", 0, false)
	k1, _ := pool.Acquire(0)
	if _, ok := pool.Acquire(0); ok {
		t.Fatal("over limit accepted")
	}
	pool.Release(k1)
	k2, ok := pool.Acquire(0)
	if !ok || k2 == "" {
		t.Fatal("slot not reclaimed")
	}
	pool.Release(k1) // double release must not inflate
	if _, ok := pool.Acquire(0); ok {
		t.Fatal("double release inflated quota")
	}
	pool = NewKeyPool(4, "sk-", 0, false)
	fresh, _ := pool.Acquire(0)
	if !pool.Validate(fresh) {
		t.Fatal("fresh key rejected")
	}
	expired, ok := pool.AcquireTTL(0, -time.Second)
	if !ok || pool.Validate(expired) {
		t.Fatal("expired key accepted")
	}
}

func TestWiringSmoke(t *testing.T) {
	if err := Smoke(); err != nil {
		t.Fatal(err)
	}
}

// Contract: masked link keeps host/structure and *** marker, never the
// full key nor its middle; limit contract counts waiting.
func TestContractMaskAndLimit(t *testing.T) {
	k, err := GenerateKey("sk-test-")
	if err != nil {
		t.Fatal(err)
	}
	out := MaskLink("https://example.invalid/v1?key=" + k)
	if strings.Contains(out, k) || strings.Contains(out, k[8:24]) ||
		!strings.Contains(out, "example.invalid") || !strings.Contains(out, "***") {
		t.Fatalf("contract mask violated: %s", out)
	}
	if CheckLimit(1, 1, 2) || !CheckLimit(1, 0, 2) {
		t.Fatal("contract limit incl waiting violated")
	}
}

// Integration: generate -> acquire -> drain -> release -> validate flow.
func TestIntegrationPoolDrainLimit(t *testing.T) {
	pool := NewKeyPool(2, "sk-", 0, false)
	k1, ok := pool.Acquire(0)
	if !ok || !pool.Validate(k1) {
		t.Fatal("acquire/validate failed")
	}
	if _, ok := pool.Acquire(1); ok {
		t.Fatal("waiting not counted in integration flow")
	}
	pool.Drain()
	if _, ok := pool.Acquire(0); ok {
		t.Fatal("drain still issues")
	}
	if !pool.Release(k1) {
		t.Fatal("release after drain failed")
	}
}

// Regression: double release must not inflate quota; expired rejected.
func TestRegressionDoubleReleaseAndExpiry(t *testing.T) {
	pool := NewKeyPool(1, "sk-", 0, false)
	k1, _ := pool.Acquire(0)
	pool.Release(k1)
	k2, ok := pool.Acquire(0)
	if !ok || k2 == "" {
		t.Fatal("slot not reclaimed")
	}
	pool.Release(k1)
	if _, ok := pool.Acquire(0); ok {
		t.Fatal("double release inflated quota")
	}
	pool2 := NewKeyPool(2, "sk-", 0, false)
	exp, ok := pool2.AcquireTTL(0, -time.Second)
	if !ok || pool2.Validate(exp) {
		t.Fatal("expired key accepted")
	}
}
