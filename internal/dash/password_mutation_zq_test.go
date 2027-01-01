package dash

// Mutation-strengthening tests for internal/dash/password.go (PR#4 e138a0af).
// change_kind=api/ui; test-writing.md read. Existing Then unchanged; these
// only add assertions. Target placement: internal/dash/password_mutation_zq_test.go

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func zqPwHandler(cfg Config) (*Collector, http.Handler) {
	c := &Collector{cfg: cfg}
	return c, c.Handler("")
}

func zqPwLogin(h http.Handler, password, remote string, headers map[string]string) *httptest.ResponseRecorder {
	form := url.Values{"password": {password}}
	req := httptest.NewRequest(http.MethodPost, "/login", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if remote != "" {
		req.RemoteAddr = remote
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func zqPwSessionCookie(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, ck := range rec.Result().Cookies() {
		if ck.Name == dashSessionCookie {
			return ck
		}
	}
	return nil
}

func zqPwGet(h http.Handler, path string, cookie *http.Cookie) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func zqPwMustLogin(t *testing.T, h http.Handler, password string) *http.Cookie {
	t.Helper()
	rec := zqPwLogin(h, password, "203.0.113.7:4321", nil)
	if rec.Code != http.StatusSeeOther {
		t.Fatalf("login code=%d body=%s", rec.Code, rec.Body.String())
	}
	ck := zqPwSessionCookie(rec)
	if ck == nil || ck.Value == "" {
		t.Fatalf("login issued no session cookie, headers=%v", rec.Header())
	}
	return ck
}

// Constants are part of the contract (cookie name, TTL, limiter budget).
func TestZQPasswordConstants(t *testing.T) {
	if DashPasswordEnv != "BRIDGE_DASH_PASSWORD" {
		t.Fatalf("DashPasswordEnv=%q", DashPasswordEnv)
	}
	if dashSessionCookie != "bridge_dash_session" {
		t.Fatalf("dashSessionCookie=%q", dashSessionCookie)
	}
	if dashSessionTTL != 7*24*time.Hour {
		t.Fatalf("dashSessionTTL=%v want 168h", dashSessionTTL)
	}
	if dashLoginMaxFails != 5 {
		t.Fatalf("dashLoginMaxFails=%d want 5", dashLoginMaxFails)
	}
	if dashLoginWindow != 5*time.Minute {
		t.Fatalf("dashLoginWindow=%v want 5m", dashLoginWindow)
	}
}

// S5 regression + S4 wiring: unset password keeps current behavior exactly;
// env enables the gate; Config wins over env; whitespace is a real password.
func TestZQPasswordUnsetEnvAndPrecedence(t *testing.T) {
	t.Setenv(DashPasswordEnv, "")
	_, h := zqPwHandler(Config{})
	if rec := zqPwGet(h, "/api/state", nil); rec.Code != http.StatusOK {
		t.Fatalf("unset api code=%d want 200", rec.Code)
	}
	if rec := zqPwGet(h, "/", nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "<!doctype html>") {
		t.Fatalf("unset root code=%d want SPA 200", rec.Code)
	}
	// No gate means /login and /logout are not special routes at all.
	for _, path := range []string{"/login", "/logout"} {
		rec := zqPwGet(h, path, nil)
		if rec.Code != http.StatusNotFound || strings.Contains(rec.Body.String(), `name="password"`) {
			t.Fatalf("unset GET %s code=%d body=%.80s want plain 404", path, rec.Code, rec.Body.String())
		}
	}
	if rec := zqPwGet(h, "/healthz", nil); rec.Code != http.StatusOK {
		t.Fatalf("unset healthz code=%d", rec.Code)
	}

	// Env alone enables the gate and is the accepted password.
	t.Setenv(DashPasswordEnv, "env-pw")
	_, h = zqPwHandler(Config{})
	if rec := zqPwGet(h, "/api/state", nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("env gate api code=%d want 401", rec.Code)
	}
	if rec := zqPwLogin(h, "wrong", "", nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("env gate wrong login code=%d", rec.Code)
	}
	zqPwMustLogin(t, h, "env-pw")

	// Config password takes precedence over env.
	_, h = zqPwHandler(Config{DashPassword: "cfg-pw"})
	if rec := zqPwLogin(h, "env-pw", "", nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("env password accepted despite cfg precedence, code=%d", rec.Code)
	}
	zqPwMustLogin(t, h, "cfg-pw")

	// Whitespace-only password is set (no trimming): gate on, space logs in.
	t.Setenv(DashPasswordEnv, "")
	_, h = zqPwHandler(Config{DashPassword: " "})
	if rec := zqPwGet(h, "/api/state", nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("space password gate api code=%d want 401", rec.Code)
	}
	if rec := zqPwLogin(h, "", "", nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("empty password vs space password code=%d want 401", rec.Code)
	}
	zqPwMustLogin(t, h, " ")
}

// S4 wiring: /healthz exemption is exact-body JSON for probe paths only.
func TestZQPasswordHealthzExemptionExact(t *testing.T) {
	_, h := zqPwHandler(Config{DashPassword: "s3cret-pw"})
	for _, path := range []string{"/healthz", "/healthz/", "/dash/healthz", "/dash/healthz/"} {
		rec := zqPwGet(h, path, nil)
		if rec.Code != http.StatusOK || rec.Body.String() != "{\"ok\":true}\n" {
			t.Fatalf("GET %s code=%d body=%q want 200 exact healthz JSON", path, rec.Code, rec.Body.String())
		}
		if ct := rec.Header().Get("Content-Type"); ct != "application/json; charset=utf-8" {
			t.Fatalf("GET %s content-type=%q", path, ct)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("GET %s cache-control=%q want no-store", path, cc)
		}
	}
	// Any method is exempt (probe semantics), still no data beyond ok.
	req := httptest.NewRequest(http.MethodPost, "/healthz", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != "{\"ok\":true}\n" {
		t.Fatalf("POST /healthz code=%d body=%q", rec.Code, rec.Body.String())
	}
	// Suffix semantics: /api/healthz also ends in /healthz and is exempt
	// (current behavior, flagged in README); lookalikes without the slash
	// boundary are not.
	if rec := zqPwGet(h, "/api/healthz", nil); rec.Code != http.StatusOK {
		t.Fatalf("GET /api/healthz code=%d want 200 (suffix exemption)", rec.Code)
	}
	for _, path := range []string{"/xhealthz", "/healthzXYZ", "/healthzz", "/health"} {
		rec := zqPwGet(h, path, nil)
		if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Body.String(), `name="password"`) {
			t.Fatalf("GET %s code=%d want 401 login page", path, rec.Code)
		}
	}
}

// S1/S3: login page shape, wrong-password variants, form parsing rules.
func TestZQPasswordLoginPageAndWrongExact(t *testing.T) {
	_, h := zqPwHandler(Config{DashPassword: "s3cret-pw"})
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		req := httptest.NewRequest(method, "/login", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		body := rec.Body.String()
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s /login code=%d want 401", method, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); ct != "text/html; charset=utf-8" {
			t.Fatalf("%s /login content-type=%q", method, ct)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("%s /login cache-control=%q", method, cc)
		}
		for _, want := range []string{
			`<form method="post" action="login">`,
			`type="password" name="password" autocomplete="current-password"`,
			`<button type="submit">登录</button>`,
		} {
			if !strings.Contains(body, want) {
				t.Fatalf("%s /login body missing %q", method, want)
			}
		}
		if strings.Contains(body, `class="err"`) || strings.Contains(body, "s3cret-pw") {
			t.Fatalf("%s /login body leaks or pre-shows error: %.200s", method, body)
		}
		if rec.Header().Get("Set-Cookie") != "" {
			t.Fatalf("%s /login set cookie %q", method, rec.Header().Get("Set-Cookie"))
		}
	}

	// Wrong variants: exact-match only, notice shown, no cookie issued.
	// Fresh IP per attempt so the limiter does not trip mid-table.
	for i, wrong := range []string{"wrong", "", "s3cret-pw ", " s3cret-pw", "S3CRET-PW", "s3cret"} {
		remote := "203.0.113." + strconv.Itoa(20+i) + ":1111"
		rec := zqPwLogin(h, wrong, remote, nil)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("wrong %q code=%d want 401", wrong, rec.Code)
		}
		if !strings.Contains(rec.Body.String(), `<p class="err">密码不正确</p>`) {
			t.Fatalf("wrong %q body missing exact notice: %.200s", wrong, rec.Body.String())
		}
		if ck := zqPwSessionCookie(rec); ck != nil && ck.Value != "" {
			t.Fatalf("wrong %q issued cookie %+v", wrong, ck)
		}
		if strings.Contains(rec.Body.String(), "s3cret-pw") {
			t.Fatalf("wrong %q page leaks password", wrong)
		}
	}

	// Password must arrive in the POST form body: query string, missing
	// field and wrong content type do not authenticate.
	req := httptest.NewRequest(http.MethodPost, "/login?password=s3cret-pw", strings.NewReader(""))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("query password code=%d want 401", rec.Code)
	}
	req = httptest.NewRequest(http.MethodPost, "/login", strings.NewReader("other=s3cret-pw"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing password field code=%d want 401", rec.Code)
	}
	req = httptest.NewRequest(http.MethodPost, "/login", strings.NewReader("password=s3cret-pw"))
	req.Header.Set("Content-Type", "text/plain")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("text/plain password code=%d want 401", rec.Code)
	}
	// Extra form fields alongside the correct password still log in.
	form := url.Values{"password": {"s3cret-pw"}, "next": {"/dash/"}}
	req = httptest.NewRequest(http.MethodPost, "/login", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusSeeOther {
		t.Fatalf("login with extra field code=%d want 303", rec.Code)
	}
}

// S1 happy: successful login redirect and every cookie attribute, expiry
// window, token structure, Secure flag rules.
func TestZQPasswordLoginSuccessCookieExact(t *testing.T) {
	_, h := zqPwHandler(Config{DashPassword: "s3cret-pw"})
	before := time.Now()
	rec := zqPwLogin(h, "s3cret-pw", "203.0.113.7:4321", nil)
	after := time.Now()
	if rec.Code != http.StatusSeeOther {
		t.Fatalf("login code=%d want 303 body=%s", rec.Code, rec.Body.String())
	}
	// Handler redirects to "./"; net/http resolves it against /login.
	if loc := rec.Header().Get("Location"); loc != "/" {
		t.Fatalf("login Location=%q want /", loc)
	}
	ck := zqPwSessionCookie(rec)
	if ck == nil {
		t.Fatal("no session cookie")
	}
	if ck.Path != "/" || !ck.HttpOnly || ck.SameSite != http.SameSiteLaxMode || ck.Secure {
		t.Fatalf("cookie attrs path=%q httponly=%v samesite=%v secure=%v", ck.Path, ck.HttpOnly, ck.SameSite, ck.Secure)
	}
	if ck.MaxAge != 604800 {
		t.Fatalf("cookie MaxAge=%d want 604800 (7d)", ck.MaxAge)
	}
	raw := rec.Header().Get("Set-Cookie")
	for _, want := range []string{"bridge_dash_session=", "Path=/", "Max-Age=604800", "HttpOnly", "SameSite=Lax"} {
		if !strings.Contains(raw, want) {
			t.Fatalf("Set-Cookie %q missing %q", raw, want)
		}
	}
	if strings.Contains(raw, "Secure") {
		t.Fatalf("plain-http Set-Cookie must not be Secure: %q", raw)
	}
	// Token is <exp-unix>.<raw-url-b64 HMAC>, exp ~= now+TTL, sig 32 bytes.
	payload, sig, ok := strings.Cut(ck.Value, ".")
	if !ok || payload == "" || sig == "" || strings.Contains(ck.Value, "s3cret-pw") {
		t.Fatalf("token shape %q", ck.Value)
	}
	exp, err := strconv.ParseInt(payload, 10, 64)
	if err != nil {
		t.Fatalf("token payload %q not unix: %v", payload, err)
	}
	lo := before.Add(dashSessionTTL).Unix() - 5
	hi := after.Add(dashSessionTTL).Unix() + 5
	if exp < lo || exp > hi {
		t.Fatalf("token exp=%d want within [%d,%d]", exp, lo, hi)
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil || len(sigBytes) != 32 {
		t.Fatalf("sig decode len=%d err=%v want 32 bytes", len(sigBytes), err)
	}
	if !dashSessionValid("s3cret-pw", ck.Value, time.Now()) {
		t.Fatal("issued token does not validate")
	}

	// Secure only over TLS or X-Forwarded-Proto: https (exact, any case).
	secureCases := []struct {
		name    string
		headers map[string]string
		want    bool
	}{
		{"xfp https", map[string]string{"X-Forwarded-Proto": "https"}, true},
		{"xfp HTTPS", map[string]string{"X-Forwarded-Proto": "HTTPS"}, true},
		{"xfp Https", map[string]string{"X-Forwarded-Proto": "Https"}, true},
		{"xfp http", map[string]string{"X-Forwarded-Proto": "http"}, false},
		{"xfp list", map[string]string{"X-Forwarded-Proto": "https, http"}, false},
		{"xfp empty", map[string]string{"X-Forwarded-Proto": ""}, false},
	}
	for _, tc := range secureCases {
		rec := zqPwLogin(h, "s3cret-pw", "203.0.113.7:4321", tc.headers)
		ck := zqPwSessionCookie(rec)
		if rec.Code != http.StatusSeeOther || ck == nil || ck.Secure != tc.want {
			t.Fatalf("%s code=%d cookie=%+v want Secure=%v", tc.name, rec.Code, ck, tc.want)
		}
	}
	form := url.Values{"password": {"s3cret-pw"}}
	req := httptest.NewRequest(http.MethodPost, "https://example.invalid/login", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if ck := zqPwSessionCookie(rec); rec.Code != http.StatusSeeOther || ck == nil || !ck.Secure {
		t.Fatalf("TLS login code=%d cookie=%+v want Secure", rec.Code, ck)
	}
}

// S3/S4: unauthenticated page-vs-API split, cookie acceptance/rejection,
// password login grants admin principal, logout clears the cookie.
func TestZQPasswordGateAccessMatrix(t *testing.T) {
	dir := t.TempDir()
	_, h := zqPwHandler(Config{
		DashPassword:        "s3cret-pw",
		ActionsAccountsPath: filepath.Join(dir, "actions-accounts.json"),
	})
	// Pages get the login form; /api/ paths get exact 401 JSON.
	for _, path := range []string{"/", "/dash/", "/api", "/apix/state", "/settings"} {
		rec := zqPwGet(h, path, nil)
		if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Body.String(), `name="password"`) {
			t.Fatalf("unauth page %s code=%d want 401 login form", path, rec.Code)
		}
	}
	for _, path := range []string{"/api/state", "/dash/api/state", "/foo/api/bar", "/api/actions/accounts"} {
		rec := zqPwGet(h, path, nil)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("unauth api %s code=%d want 401", path, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
			t.Fatalf("unauth api %s content-type=%q want JSON", path, ct)
		}
		var m map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil || len(m) != 2 ||
			m["ok"] != false || m["error"] != "login required" {
			t.Fatalf("unauth api %s body=%s want exact login-required JSON", path, rec.Body.String())
		}
	}

	ck := zqPwMustLogin(t, h, "s3cret-pw")
	if rec := zqPwGet(h, "/api/state", ck); rec.Code != http.StatusOK {
		t.Fatalf("api with cookie code=%d want 200", rec.Code)
	}
	if rec := zqPwGet(h, "/", ck); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "<!doctype html>") {
		t.Fatalf("root with cookie code=%d want SPA 200", rec.Code)
	}
	// Password principal is admin: actions list (admin-only) passes and a
	// CSRF-headed write succeeds; without CSRF the write is still 403.
	if rec := zqPwGet(h, "/api/actions/accounts", ck); rec.Code != http.StatusOK {
		t.Fatalf("actions list with password cookie code=%d want 200 (admin principal) body=%s", rec.Code, rec.Body.String())
	}
	addBody := `{"name":"cozzy1141","owner":"cozzy1141","repo":"helloworld-1","agent_branch":"feature-agent-test","token_ref":"cred://github/cozzy1141"}`
	req := httptest.NewRequest(http.MethodPost, "/api/actions/accounts", strings.NewReader(addBody))
	req.AddCookie(ck)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("actions add without CSRF code=%d want 403", rec.Code)
	}
	req = httptest.NewRequest(http.MethodPost, "/api/actions/accounts", strings.NewReader(addBody))
	req.AddCookie(ck)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Bridge-Dash", "1")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("actions add with cookie+CSRF code=%d body=%s", rec.Code, rec.Body.String())
	}

	// Forged, expired, empty and wrong-name cookies are all rejected.
	expired := dashSessionToken("s3cret-pw", time.Now().Add(-time.Hour))
	badCookies := []*http.Cookie{
		{Name: dashSessionCookie, Value: "9999999999.forged"},
		{Name: dashSessionCookie, Value: expired},
		{Name: dashSessionCookie, Value: ""},
		{Name: "other_cookie", Value: ck.Value},
		{Name: dashSessionCookie, Value: ck.Value + "x"},
	}
	for _, bad := range badCookies {
		if rec := zqPwGet(h, "/api/state", bad); rec.Code != http.StatusUnauthorized {
			t.Fatalf("bad cookie %q=%q code=%d want 401", bad.Name, bad.Value, rec.Code)
		}
	}

	// Logout clears the cookie and redirects to login, with or without a
	// session, for GET and POST, under a proxy prefix too.
	// Handler redirects to relative "login"; net/http resolves it against
	// the request path, preserving any proxy prefix.
	for _, tc := range []struct{ method, path, wantLoc string }{
		{http.MethodGet, "/logout", "/login"},
		{http.MethodPost, "/logout", "/login"},
		{http.MethodGet, "/dash/logout", "/dash/login"},
		{http.MethodGet, "/logout/", "/logout/login"},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		req.AddCookie(ck)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != tc.wantLoc {
			t.Fatalf("%s %s code=%d location=%q want 303 %s", tc.method, tc.path, rec.Code, rec.Header().Get("Location"), tc.wantLoc)
		}
		cleared := zqPwSessionCookie(rec)
		if cleared == nil || cleared.Value != "" || cleared.Path != "/" || !cleared.HttpOnly ||
			cleared.SameSite != http.SameSiteLaxMode {
			t.Fatalf("%s %s cleared cookie=%+v", tc.method, tc.path, cleared)
		}
		if raw := rec.Header().Get("Set-Cookie"); !strings.Contains(raw, "Max-Age=0") {
			t.Fatalf("%s %s Set-Cookie=%q want Max-Age=0", tc.method, tc.path, raw)
		}
	}
	if rec := zqPwGet(h, "/logout", nil); rec.Code != http.StatusSeeOther {
		t.Fatalf("logout without cookie code=%d want 303", rec.Code)
	}
}

// S3 error + S2 boundary: rate limit trips exactly after 5 failures,
// per-IP, correct password also blocked, success resets, bad form neither
// counts nor resets.
func TestZQPasswordRateLimitExactBoundary(t *testing.T) {
	_, h := zqPwHandler(Config{DashPassword: "s3cret-pw"})
	ipA, ipB := "203.0.113.9:1234", "203.0.113.10:1234"
	for i := 1; i <= 5; i++ {
		if rec := zqPwLogin(h, "wrong", ipA, nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("failure %d code=%d want 401 (limit trips after 5)", i, rec.Code)
		}
	}
	rec := zqPwLogin(h, "wrong", ipA, nil)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("6th attempt code=%d want 429", rec.Code)
	}
	if rec.Body.String() != "too many login attempts\n" {
		t.Fatalf("429 body=%q want exact", rec.Body.String())
	}
	if ra := rec.Header().Get("Retry-After"); ra != "300" {
		t.Fatalf("Retry-After=%q want 300", ra)
	}
	// Even the correct password is refused while blocked, no cookie.
	rec = zqPwLogin(h, "s3cret-pw", ipA, nil)
	if rec.Code != http.StatusTooManyRequests || zqPwSessionCookie(rec) != nil {
		t.Fatalf("correct while blocked code=%d cookie=%v want 429/none", rec.Code, zqPwSessionCookie(rec))
	}
	// A different IP is unaffected.
	if rec := zqPwLogin(h, "wrong", ipB, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("other IP wrong code=%d want 401", rec.Code)
	}
	if rec := zqPwLogin(h, "s3cret-pw", ipB, nil); rec.Code != http.StatusSeeOther {
		t.Fatalf("other IP correct code=%d want 303", rec.Code)
	}

	// Success resets the counter: 4 wrong, success, 4 wrong, 5th wrong is
	// still 401, 6th is 429.
	_, h = zqPwHandler(Config{DashPassword: "s3cret-pw"})
	for i := 0; i < 4; i++ {
		zqPwLogin(h, "wrong", ipA, nil)
	}
	if rec := zqPwLogin(h, "s3cret-pw", ipA, nil); rec.Code != http.StatusSeeOther {
		t.Fatalf("reset login code=%d", rec.Code)
	}
	for i := 1; i <= 5; i++ {
		if rec := zqPwLogin(h, "wrong", ipA, nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("post-reset failure %d code=%d want 401", i, rec.Code)
		}
	}
	if rec := zqPwLogin(h, "wrong", ipA, nil); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("post-reset 6th code=%d want 429", rec.Code)
	}

	// Malformed form is a 400 that never trips the limiter by itself.
	_, h = zqPwHandler(Config{DashPassword: "s3cret-pw"})
	badForm := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/login", strings.NewReader("%zz"))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.RemoteAddr = ipA
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	for i := 0; i < 6; i++ {
		if rec := badForm(); rec.Code != http.StatusBadRequest || rec.Body.String() != "bad form\n" {
			t.Fatalf("bad form %d code=%d body=%q want 400 exact", i, rec.Code, rec.Body.String())
		}
	}
	// And it does not reset an in-progress failure count either.
	for i := 0; i < 4; i++ {
		zqPwLogin(h, "wrong", ipA, nil)
	}
	badForm()
	if rec := zqPwLogin(h, "wrong", ipA, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("5th failure after bad form code=%d want 401", rec.Code)
	}
	if rec := zqPwLogin(h, "wrong", ipA, nil); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("6th after bad form code=%d want 429 (bad form must not reset)", rec.Code)
	}

	// RemoteAddr without a port buckets by the whole string; IPv6 buckets
	// by address across ports.
	_, h = zqPwHandler(Config{DashPassword: "s3cret-pw"})
	for i := 0; i < 5; i++ {
		zqPwLogin(h, "wrong", "203.0.113.99", nil)
	}
	if rec := zqPwLogin(h, "wrong", "203.0.113.99", nil); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("no-port bucket 6th code=%d want 429", rec.Code)
	}
	if rec := zqPwLogin(h, "wrong", "203.0.113.99:1111", nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("same IP with port is a different bucket, code=%d want 401", rec.Code)
	}
	_, h = zqPwHandler(Config{DashPassword: "s3cret-pw"})
	for i := 0; i < 5; i++ {
		zqPwLogin(h, "wrong", "[2001:db8::1]:"+strconv.Itoa(1000+i), nil)
	}
	if rec := zqPwLogin(h, "wrong", "[2001:db8::1]:9999", nil); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("ipv6 bucket 6th code=%d want 429", rec.Code)
	}
	if rec := zqPwLogin(h, "wrong", "[2001:db8::2]:9999", nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("other ipv6 code=%d want 401", rec.Code)
	}
}

// Unit: limiter window pruning boundaries (t == cut is pruned, cut+1s kept).
func TestZQPasswordLimiterUnitBoundaries(t *testing.T) {
	now := time.Unix(1700000000, 0)
	newLimiter := func() *dashLoginLimiter {
		return &dashLoginLimiter{fails: map[string][]time.Time{}}
	}
	l := newLimiter()
	for i := 0; i < dashLoginMaxFails-1; i++ {
		l.fail("1.2.3.4", now)
	}
	if l.blocked("1.2.3.4", now) {
		t.Fatal("blocked at maxFails-1")
	}
	l.fail("1.2.3.4", now)
	if !l.blocked("1.2.3.4", now) {
		t.Fatal("not blocked at exactly maxFails")
	}
	if l.blocked("5.6.7.8", now) {
		t.Fatal("other IP blocked")
	}
	l.ok("1.2.3.4")
	if l.blocked("1.2.3.4", now) || len(l.fails["1.2.3.4"]) != 0 {
		t.Fatal("ok() did not clear failures")
	}

	// Failures exactly one window old are pruned; one second younger block.
	l = newLimiter()
	for i := 0; i < dashLoginMaxFails; i++ {
		l.fail("1.2.3.4", now.Add(-dashLoginWindow))
	}
	if l.blocked("1.2.3.4", now) {
		t.Fatal("failures at exactly now-window must be pruned")
	}
	l = newLimiter()
	for i := 0; i < dashLoginMaxFails; i++ {
		l.fail("1.2.3.4", now.Add(-dashLoginWindow).Add(time.Second))
	}
	if !l.blocked("1.2.3.4", now) {
		t.Fatal("failures at now-window+1s must still block")
	}
	if l.blocked("1.2.3.4", now.Add(time.Second)) {
		t.Fatal("failures must expire one second later")
	}
	// Mixed ages: only in-window failures count toward the limit.
	l = newLimiter()
	for i := 0; i < 3; i++ {
		l.fail("1.2.3.4", now.Add(-dashLoginWindow).Add(-time.Minute))
	}
	for i := 0; i < 4; i++ {
		l.fail("1.2.3.4", now)
	}
	if l.blocked("1.2.3.4", now) {
		t.Fatal("stale failures counted toward limit")
	}
	l.fail("1.2.3.4", now)
	if !l.blocked("1.2.3.4", now) {
		t.Fatal("5th in-window failure must block")
	}
}

// Unit: session token expiry boundary and tamper rejection; key derivation.
func TestZQPasswordSessionTokenBoundaries(t *testing.T) {
	exp := time.Unix(1800000000, 0)
	token := dashSessionToken("pw-one", exp)
	if token != dashSessionToken("pw-one", exp) {
		t.Fatal("token not deterministic for same password+exp")
	}
	payload, _, _ := strings.Cut(token, ".")
	if payload != strconv.FormatInt(exp.Unix(), 10) {
		t.Fatalf("payload=%q want exp unix", payload)
	}
	if !dashSessionValid("pw-one", token, exp.Add(-time.Second)) {
		t.Fatal("valid token rejected before exp")
	}
	if !dashSessionValid("pw-one", token, exp) {
		t.Fatal("token must still be valid at exactly exp")
	}
	if dashSessionValid("pw-one", token, exp.Add(time.Second)) {
		t.Fatal("token accepted after exp")
	}
	if dashSessionValid("pw-two", token, exp.Add(-time.Second)) {
		t.Fatal("token accepted under wrong password")
	}
	// Tampered signature, tampered payload, malformed shapes.
	flipped := token[:len(token)-1] + "A"
	if flipped == token {
		flipped = token[:len(token)-1] + "B"
	}
	_, sig, _ := strings.Cut(token, ".")
	invalid := []string{
		flipped,
		strconv.FormatInt(exp.Unix()+3600, 10) + "." + sig,
		"nodothere",
		"1800000000.",
		".abc",
		"abc.def",
		"",
		".",
		token + ".extra",
	}
	for _, bad := range invalid {
		if dashSessionValid("pw-one", bad, exp.Add(-time.Second)) {
			t.Fatalf("invalid token %q accepted", bad)
		}
	}
	key1, key2 := dashSessionKey("pw-one"), dashSessionKey("pw-two")
	if len(key1) != 32 || string(key1) != string(dashSessionKey("pw-one")) || string(key1) == string(key2) {
		t.Fatal("session key must be deterministic 32 bytes, password-dependent")
	}
	plain := sha256.Sum256([]byte("pw-one"))
	if string(key1) == string(plain[:]) {
		t.Fatal("session key must be domain-separated, not plain sha256(password)")
	}
}

// S4 wiring: password gate is outermost; with AdminStore configured both
// layers must pass and the inner role still applies.
func TestZQPasswordDoubleLayerWithAdminStore(t *testing.T) {
	dir := t.TempDir()
	st, err := NewAdminStore(filepath.Join(dir, "admins.json"), filepath.Join(dir, "audit.jsonl"), "", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertUser("admin", "apw", RoleAdmin); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertUser("view", "vpw", RoleViewer); err != nil {
		t.Fatal(err)
	}
	_, h := zqPwHandler(Config{
		AdminStore:          st,
		DashPassword:        "s3cret-pw",
		ActionsAccountsPath: filepath.Join(dir, "actions-accounts.json"),
	})
	get := func(cookie *http.Cookie, user, pass string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/actions/accounts", nil)
		if cookie != nil {
			req.AddCookie(cookie)
		}
		if user != "" {
			req.SetBasicAuth(user, pass)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	// Basic admin alone hits the outer password gate first.
	if rec := get(nil, "admin", "apw"); rec.Code != http.StatusUnauthorized ||
		!strings.Contains(rec.Body.String(), "login required") {
		t.Fatalf("basic-only code=%d body=%s want password gate 401", rec.Code, rec.Body.String())
	}
	ck := zqPwMustLogin(t, h, "s3cret-pw")
	// Cookie alone then hits Basic auth.
	rec := get(ck, "", "")
	if rec.Code != http.StatusUnauthorized || rec.Header().Get("WWW-Authenticate") == "" {
		t.Fatalf("cookie-only code=%d www-auth=%q want Basic 401", rec.Code, rec.Header().Get("WWW-Authenticate"))
	}
	// Cookie + viewer: inner role forbids; cookie + admin passes.
	if rec := get(ck, "view", "vpw"); rec.Code != http.StatusForbidden {
		t.Fatalf("cookie+viewer code=%d want 403", rec.Code)
	}
	if rec := get(ck, "admin", "apw"); rec.Code != http.StatusOK {
		t.Fatalf("cookie+admin code=%d want 200 body=%s", rec.Code, rec.Body.String())
	}
}

// S4 wiring: login/logout suffix routing under proxy prefixes, lookalikes
// are not login endpoints.
func TestZQPasswordPathSuffixSemantics(t *testing.T) {
	_, h := zqPwHandler(Config{DashPassword: "s3cret-pw"})
	loginAt := func(path string) *httptest.ResponseRecorder {
		form := url.Values{"password": {"s3cret-pw"}}
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(form.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	// Relative "./" resolves against the login path (proxy prefix kept).
	for _, tc := range []struct{ path, wantLoc string }{
		{"/login", "/"},
		{"/login/", "/login/"},
		{"/dash/login", "/dash/"},
		{"/dash/login/", "/dash/login/"},
	} {
		rec := loginAt(tc.path)
		if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != tc.wantLoc ||
			zqPwSessionCookie(rec) == nil {
			t.Fatalf("POST %s code=%d location=%q want 303 %s with cookie", tc.path, rec.Code, rec.Header().Get("Location"), tc.wantLoc)
		}
	}
	for _, path := range []string{"/xlogin", "/loginx", "/logins"} {
		rec := loginAt(path)
		if rec.Code != http.StatusUnauthorized || zqPwSessionCookie(rec) != nil {
			t.Fatalf("POST %s code=%d want 401 no cookie (not a login endpoint)", path, rec.Code)
		}
	}
	if rec := zqPwGet(h, "/dash/login", nil); rec.Code != http.StatusUnauthorized ||
		!strings.Contains(rec.Body.String(), `action="login"`) {
		t.Fatalf("GET /dash/login code=%d want login form", rec.Code)
	}
}
