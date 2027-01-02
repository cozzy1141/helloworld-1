package loginflow

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

// MuseAdapter is the first provider adapter. Login itself happens in the
// user's own browser: Google OAuth inside an embedded WebView/iframe is
// blocked by Google (disallowed_useragent) and Muse session cookies are
// HttpOnly, so dash cannot host the login form; it captures the resulting
// cookie via paste / export guide instead. Validate mirrors the daemon's
// auth_check: POST {origin}/api/auth/check {} with the cookie header.
type MuseAdapter struct {
	Origin string // default https://muse.ai; tests inject httptest URL
	Client *http.Client
}

func (a *MuseAdapter) ID() string        { return "muse" }
func (a *MuseAdapter) Domains() []string { return []string{".muse.ai", ".meta.com"} }

func (a *MuseAdapter) StartAttempt() Attempt {
	return Attempt{
		Provider: "muse", LoginURL: "https://muse.ai/",
		Channels: []string{"paste", "bookmarklet", "export-guide"},
		Instructions: "在自己的浏览器打开 muse.ai 完成 Google 登录（内嵌登录被 Google 拦截，dash 不托管登录表单），" +
			"再用 Get cookies.txt LOCALLY 导出 muse.ai 与 meta.com 的 cookie 粘贴到这里。",
	}
}

func (a *MuseAdapter) Validate(ctx context.Context, cap Capture) (Identity, error) {
	origin := strings.TrimSuffix(a.Origin, "/")
	if origin == "" {
		origin = "https://muse.ai"
	}
	client := a.Client
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, origin+"/api/auth/check", bytes.NewReader([]byte("{}")))
	if err != nil {
		return Identity{}, stepErr("validate", "request", "校验请求构造失败")
	}
	req.Header.Set("Cookie", cap.Header())
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "https://muse.ai")
	req.Header.Set("Referer", "https://muse.ai/")
	resp, err := client.Do(req)
	if err != nil {
		return Identity{}, stepErr("validate", "network", "校验请求失败（网络/代理）：%v", err)
	}
	defer resp.Body.Close()
	var body map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&body)
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return Identity{}, stepErr("validate", "expired", "登录已过期或被拒绝（HTTP %d），请重新登录后导出", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK || body["ok"] != true {
		return Identity{}, stepErr("validate", "rejected", "auth/check 未通过（HTTP %d）", resp.StatusCode)
	}
	id := Identity{AuthState: "online"}
	id.Email = findString(body, "email")
	id.AccountID = findString(body, "account_id", "user_id", "id")
	if q, ok := findNumber(body, "quota_percent"); ok {
		qi := int(q)
		id.QuotaPercent = &qi
	}
	id.QuotaText = findString(body, "quota_text")
	if id.Email == "" {
		id.Email, id.AccountID = identityFromCookies(cap, id.AccountID)
	}
	return id, nil
}

// walkJSON visits every map node depth-first; finders share one traversal.
func walkJSON(v any, fn func(map[string]any) bool) bool {
	switch t := v.(type) {
	case map[string]any:
		if fn(t) {
			return true
		}
		for _, child := range t {
			if walkJSON(child, fn) {
				return true
			}
		}
	case []any:
		for _, child := range t {
			if walkJSON(child, fn) {
				return true
			}
		}
	}
	return false
}

func findString(v any, keys ...string) string {
	found := ""
	walkJSON(v, func(m map[string]any) bool {
		for _, k := range keys {
			if s, ok := m[k].(string); ok && s != "" && strings.Contains(s, "@") == (k == "email") {
				found = s
				return true
			}
		}
		return false
	})
	return found
}

func findNumber(v any, key string) (float64, bool) {
	var found float64
	ok := walkJSON(v, func(m map[string]any) bool {
		if n, isNum := m[key].(float64); isNum {
			found = n
			return true
		}
		return false
	})
	return found, ok
}

// identityFromCookies derives email/account id from JWT-shaped cookie values
// (payload claims only; signature is not trusted for auth, auth/check already
// proved the session — this is display/derivation only).
func identityFromCookies(cap Capture, accountID string) (string, string) {
	for _, ck := range cap.Cookies {
		parts := strings.Split(ck.Value, ".")
		if len(parts) != 3 {
			continue
		}
		payload, err := base64.RawURLEncoding.DecodeString(parts[1])
		if err != nil {
			continue
		}
		var claims map[string]any
		if json.Unmarshal(payload, &claims) != nil {
			continue
		}
		email := findString(claims, "email")
		if accountID == "" {
			accountID = findString(claims, "sub", "user_id", "account_id")
		}
		if email != "" {
			return email, accountID
		}
	}
	return "", accountID
}
