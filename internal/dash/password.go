package dash

// Dash 密码门（BRIDGE_DASH_PASSWORD）：环境变量注入的单密码登录。
//
// 语义：未设置（空）= 保持现状（现有 Basic/AdminStore/TrustProxy 链不变，
// 不锁死已部署实例）；设置后为最外层门，全部页面/API 需先登录
// （简单登录页 + session cookie），仅 /healthz 豁免给部署探针。
// 密码值只来自环境变量/Config 注入，不落盘、不进日志、不回前端。

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DashPasswordEnv 是 dash 登录密码的环境变量名（值部署时注入）。
const DashPasswordEnv = "BRIDGE_DASH_PASSWORD"

const (
	dashSessionCookie = "bridge_dash_session"
	dashSessionTTL    = 7 * 24 * time.Hour
	// 登录失败限速：同一 IP 窗口内失败达上限后 429，直到窗口过期。
	dashLoginMaxFails = 5
	dashLoginWindow   = 5 * time.Minute
)

// dashPassword 解析生效密码：Config 注入优先，空则读环境变量。
func (c *Collector) dashPassword() string {
	if c.cfg.DashPassword != "" {
		return c.cfg.DashPassword
	}
	return os.Getenv(DashPasswordEnv)
}

type dashLoginLimiter struct {
	mu    sync.Mutex
	fails map[string][]time.Time
}

func (l *dashLoginLimiter) blocked(ip string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prune(ip, now)
	return len(l.fails[ip]) >= dashLoginMaxFails
}

func (l *dashLoginLimiter) fail(ip string, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prune(ip, now)
	l.fails[ip] = append(l.fails[ip], now)
}

func (l *dashLoginLimiter) ok(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.fails, ip)
}

func (l *dashLoginLimiter) prune(ip string, now time.Time) {
	cut := now.Add(-dashLoginWindow)
	kept := l.fails[ip][:0]
	for _, t := range l.fails[ip] {
		if t.After(cut) {
			kept = append(kept, t)
		}
	}
	if len(kept) == 0 {
		delete(l.fails, ip)
	} else {
		l.fails[ip] = kept
	}
}

func dashSessionKey(password string) []byte {
	sum := sha256.Sum256([]byte("bridge-dash-session\x00" + password))
	return sum[:]
}

func dashSessionToken(password string, exp time.Time) string {
	payload := strconv.FormatInt(exp.Unix(), 10)
	mac := hmac.New(sha256.New, dashSessionKey(password))
	mac.Write([]byte(payload))
	return payload + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func dashSessionValid(password, token string, now time.Time) bool {
	payload, sig, ok := strings.Cut(token, ".")
	if !ok {
		return false
	}
	exp, err := strconv.ParseInt(payload, 10, 64)
	if err != nil || now.Unix() > exp {
		return false
	}
	want := dashSessionToken(password, time.Unix(exp, 0))
	return subtle.ConstantTimeCompare([]byte(token), []byte(want)) == 1 && sig != ""
}

// passwordGate 是最外层登录门。password 为空时原样返回 next（现状不变）。
func (c *Collector) passwordGate(next http.Handler) http.Handler {
	password := c.dashPassword()
	if password == "" {
		return next
	}
	log.Printf("dash_password_gate=on")
	limiter := &dashLoginLimiter{fails: map[string][]time.Time{}}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimSuffix(r.URL.Path, "/")
		// 部署探针豁免：仅 liveness，不带任何数据。
		if dashPathIs(p, "/healthz") {
			next.ServeHTTP(w, r)
			return
		}
		if dashPathIs(p, "/login") {
			c.handleDashLogin(w, r, password, limiter)
			return
		}
		if dashPathIs(p, "/logout") {
			http.SetCookie(w, &http.Cookie{Name: dashSessionCookie, Value: "", Path: "/",
				MaxAge: -1, HttpOnly: true, SameSite: http.SameSiteLaxMode})
			http.Redirect(w, r, "login", http.StatusSeeOther)
			return
		}
		if ck, err := r.Cookie(dashSessionCookie); err == nil &&
			dashSessionValid(password, ck.Value, time.Now()) {
			// 密码登录即管理员主体；内层 Basic/AdminStore 若另有配置仍会
			// 在其后校验并覆盖主体（双层时两层都要过）。
			ctx := context.WithValue(r.Context(), principalKey{},
				&Principal{User: "dash", Role: RoleAdmin})
			next.ServeHTTP(w, r.WithContext(ctx))
			return
		}
		if strings.Contains(p, "/api/") {
			writeJSONStatus(w, http.StatusUnauthorized,
				map[string]any{"ok": false, "error": "login required"})
			return
		}
		serveDashLoginPage(w, "")
	})
}

// dashPathIs 后缀匹配路径，兼容反代保留前缀（/dash/login 等）。
func dashPathIs(p, suffix string) bool {
	return p == suffix || strings.HasSuffix(p, suffix)
}

func (c *Collector) handleDashLogin(w http.ResponseWriter, r *http.Request, password string, limiter *dashLoginLimiter) {
	if r.Method != http.MethodPost {
		serveDashLoginPage(w, "")
		return
	}
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	if ip == "" {
		ip = r.RemoteAddr
	}
	now := time.Now()
	if limiter.blocked(ip, now) {
		w.Header().Set("Retry-After", strconv.Itoa(int(dashLoginWindow.Seconds())))
		http.Error(w, "too many login attempts", http.StatusTooManyRequests)
		return
	}
	if err := r.ParseForm(); err != nil {
		http.Error(w, "bad form", http.StatusBadRequest)
		return
	}
	got := sha256.Sum256([]byte(r.PostFormValue("password")))
	want := sha256.Sum256([]byte(password))
	if subtle.ConstantTimeCompare(got[:], want[:]) != 1 {
		limiter.fail(ip, now)
		c.recordEvidence("dash-login-fail:"+strconv.FormatInt(now.UnixMilli(), 10),
			"dash_login_fail", "fail remote="+ip, nil)
		serveDashLoginPage(w, "密码不正确")
		return
	}
	limiter.ok(ip)
	log.Printf("dash_login_ok")
	c.recordEvidence("dash-login:"+strconv.FormatInt(now.UnixMilli(), 10),
		"dash_login_ok", "ok remote="+ip, nil)
	http.SetCookie(w, &http.Cookie{
		Name:     dashSessionCookie,
		Value:    dashSessionToken(password, now.Add(dashSessionTTL)),
		Path:     "/",
		MaxAge:   int(dashSessionTTL.Seconds()),
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https"),
	})
	// 相对跳回面板根（兼容反代前缀 /dash/login -> /dash/）。
	http.Redirect(w, r, "./", http.StatusSeeOther)
}

func serveDashLoginPage(w http.ResponseWriter, notice string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusUnauthorized)
	note := ""
	if notice != "" {
		note = fmt.Sprintf(`<p class="err">%s</p>`, notice)
	}
	_, _ = w.Write([]byte(`<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>bridge dash 登录</title><style>
body{background:#16181a;color:#e8e8e8;font-family:system-ui,sans-serif;
display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
form{background:#222528;padding:28px;border-radius:12px;width:min(88vw,320px)}
h1{font-size:18px;margin:0 0 18px}input,button{width:100%;min-height:48px;
box-sizing:border-box;border-radius:8px;border:1px solid #3a3f44;font-size:16px}
input{background:#16181a;color:#e8e8e8;padding:0 12px;margin-bottom:12px}
button{background:#3a3f44;color:#fff;border:0}.err{color:#ff8a80;margin:0 0 12px}
</style></head><body><form method="post" action="login">
<h1>bridge dash</h1>` + note + `
<input type="password" name="password" autocomplete="current-password"
placeholder="密码" autofocus>
<button type="submit">登录</button></form></body></html>`))
}
