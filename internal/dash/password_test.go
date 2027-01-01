package dash

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

// S1 happy / S3 error / S4 wiring: password gate on.
func TestDashPasswordGateBlocksAndLogin(t *testing.T) {
	c := &Collector{cfg: Config{DashPassword: "s3cret-pw"}}
	h := c.Handler("")

	// No cookie: page is the login form, API is 401 JSON.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Body.String(), `name="password"`) {
		t.Fatalf("page without cookie: code=%d body=%.120s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "s3cret-pw") {
		t.Fatal("login page leaks password")
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/state", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("api without cookie: code=%d", rec.Code)
	}

	// Wrong password: 401, no session cookie.
	form := url.Values{"password": {"wrong"}}
	req := httptest.NewRequest(http.MethodPost, "/login", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong password: code=%d", rec.Code)
	}
	for _, ck := range rec.Result().Cookies() {
		if ck.Name == dashSessionCookie && ck.Value != "" {
			t.Fatal("wrong password issued session cookie")
		}
	}

	// Correct password: redirect + HttpOnly SameSite cookie, then page/API pass.
	form = url.Values{"password": {"s3cret-pw"}}
	req = httptest.NewRequest(http.MethodPost, "/login", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusSeeOther {
		t.Fatalf("correct password: code=%d body=%.120s", rec.Code, rec.Body.String())
	}
	var sess *http.Cookie
	for _, ck := range rec.Result().Cookies() {
		if ck.Name == dashSessionCookie {
			sess = ck
		}
	}
	if sess == nil || sess.Value == "" || !sess.HttpOnly || sess.SameSite != http.SameSiteLaxMode {
		t.Fatalf("session cookie: %+v", sess)
	}
	req = httptest.NewRequest(http.MethodGet, "/api/state", nil)
	req.AddCookie(sess)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("api with cookie: code=%d", rec.Code)
	}

	// Forged cookie is rejected.
	req = httptest.NewRequest(http.MethodGet, "/api/state", nil)
	req.AddCookie(&http.Cookie{Name: dashSessionCookie, Value: "9999999999.forged"})
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("forged cookie: code=%d", rec.Code)
	}
}

// S4 wiring: /healthz is exempt for deployment probes even with gate on.
func TestDashPasswordHealthzExempt(t *testing.T) {
	c := &Collector{cfg: Config{DashPassword: "s3cret-pw"}}
	rec := httptest.NewRecorder()
	c.Handler("").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("healthz: code=%d body=%s", rec.Code, rec.Body.String())
	}
}

// S2 boundary + S5 regression: unset/empty password keeps current behavior.
func TestDashPasswordUnsetKeepsOpen(t *testing.T) {
	t.Setenv(DashPasswordEnv, "")
	c := &Collector{cfg: Config{}}
	rec := httptest.NewRecorder()
	c.Handler("").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/state", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("unset password api: code=%d", rec.Code)
	}
}

// S4 wiring: env var alone (no Config field) enables the gate.
func TestDashPasswordFromEnv(t *testing.T) {
	t.Setenv(DashPasswordEnv, "env-pw")
	c := &Collector{cfg: Config{}}
	rec := httptest.NewRecorder()
	c.Handler("").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/state", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("env password api: code=%d", rec.Code)
	}
}

// S3 error: repeated failures are rate limited per IP.
func TestDashPasswordRateLimit(t *testing.T) {
	c := &Collector{cfg: Config{DashPassword: "s3cret-pw"}}
	h := c.Handler("")
	var last int
	for i := 0; i < 8; i++ {
		form := url.Values{"password": {"wrong"}}
		req := httptest.NewRequest(http.MethodPost, "/login", strings.NewReader(form.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.RemoteAddr = "203.0.113.9:1234"
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		last = rec.Code
	}
	if last != http.StatusTooManyRequests {
		t.Fatalf("after repeated failures: code=%d want 429", last)
	}
}
