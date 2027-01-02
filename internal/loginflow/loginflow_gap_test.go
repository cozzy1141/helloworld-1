package loginflow

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// S2 then_hash=cb084ab7: JSON/Netscape cookie missing the required .meta.com
// domain must fail in the domain step, say which domain is missing, and never
// leak the cookie value. Header format has no domain metadata and remains
// provider-scoped.
func TestGapParseCaptureMissingRequiredDomain(t *testing.T) {
	now := time.Unix(1800000000, 0)
	const fakeCookie = "FAKE_COOKIE_S2_MISSING_META_DO_NOT_USE"
	raw := `[{"name":"sess","value":"` + fakeCookie + `","domain":".muse.ai","path":"/"}]`
	_, err := ParseCapture(raw, museDomains, now)
	if err == nil {
		t.Fatalf("missing .meta.com domain must be rejected")
	}
	var se *StepError
	if !errors.As(err, &se) || se.Step != "domain" {
		t.Fatalf("err=%v want StepError step=domain", err)
	}
	msg := err.Error()
	if !strings.Contains(msg, "meta.com") {
		t.Fatalf("domain error must name the missing domain meta.com: %q", msg)
	}
	if !strings.Contains(msg, "缺") && !strings.Contains(strings.ToLower(msg), "missing") {
		t.Fatalf("domain error must explain what is missing: %q", msg)
	}
	if strings.Contains(msg, fakeCookie) {
		t.Fatalf("domain error leaked cookie value: %q", msg)
	}
}
