// Package loginflow is the generic login-to-session abstraction: a provider
// adapter knows how to start a login attempt, capture cookies, and validate
// them; the flow stores the cookie header only as broker-vault ciphertext
// (via Store), injects only a cred ref into the consumer daemon, and runs a
// canary. The generic layer carries no provider-specific fields.
package loginflow

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// StepError tags which flow step failed so the UI can report precisely:
// format|domain|expired|validate|store|inject|canary. It never carries a
// cookie value.
type StepError struct {
	Step string
	Code string
	Msg  string
}

func (e *StepError) Error() string { return e.Step + ": " + e.Msg }

func stepErr(step, code, format string, args ...any) *StepError {
	return &StepError{Step: step, Code: code, Msg: fmt.Sprintf(format, args...)}
}

// Cookie is one captured cookie. Value is secret: never log or return it.
type Cookie struct {
	Name    string
	Value   string
	Domain  string
	Path    string
	Expires time.Time
}

// Capture is a parsed cookie set in one of the three import formats.
type Capture struct {
	Format  string // json|netscape|header
	Cookies []Cookie
}

// Header renders the Cookie request header value.
func (c Capture) Header() string {
	parts := make([]string, 0, len(c.Cookies))
	for _, ck := range c.Cookies {
		parts = append(parts, ck.Name+"="+ck.Value)
	}
	return strings.Join(parts, "; ")
}

const maxPasteBytes = 128 << 10

// ParseCapture auto-detects JSON array / Netscape cookies.txt / Cookie
// header, keeps only allowedDomains (suffix match, leading dot optional),
// drops expired cookies, and dedupes by name (last wins). Header format has
// no domain information, so it is accepted as provider-scoped by the paste
// context and validated by the adapter's auth check.
func ParseCapture(raw string, allowedDomains []string, now time.Time) (Capture, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return Capture{}, stepErr("format", "empty", "粘贴内容为空")
	}
	if len(raw) > maxPasteBytes {
		return Capture{}, stepErr("format", "too-large", "粘贴内容超过 %d KiB", maxPasteBytes>>10)
	}
	var (
		cap Capture
		err error
	)
	switch {
	case strings.HasPrefix(raw, "[") || strings.HasPrefix(raw, "{"):
		cap, err = parseJSON(raw)
	case strings.Contains(raw, "\t"):
		cap, err = parseNetscape(raw)
	default:
		cap, err = parseHeader(raw)
	}
	if err != nil {
		return Capture{}, err
	}
	kept := map[string]Cookie{}
	order := []string{}
	expired, foreign := 0, 0
	for _, ck := range cap.Cookies {
		if ck.Name == "" || ck.Value == "" {
			continue
		}
		if ck.Domain != "" && !domainAllowed(ck.Domain, allowedDomains) {
			foreign++
			continue
		}
		if !ck.Expires.IsZero() && ck.Expires.Before(now) {
			expired++
			continue
		}
		if _, seen := kept[ck.Name]; !seen {
			order = append(order, ck.Name)
		}
		kept[ck.Name] = ck
	}
	if len(kept) == 0 {
		if expired > 0 && foreign == 0 {
			return Capture{}, stepErr("expired", "all-expired", "cookie 已过期，请重新登录后导出")
		}
		return Capture{}, stepErr("domain", "no-provider-domain", "没有 %s 域的 cookie，请确认导出的是登录站点", strings.Join(allowedDomains, " / "))
	}
	cap.Cookies = cap.Cookies[:0]
	for _, name := range order {
		cap.Cookies = append(cap.Cookies, kept[name])
	}
	// Formats carrying domain metadata must cover every required provider
	// domain (e.g. muse.ai AND meta.com); a partial export would store a
	// session that can never canary. Header format has no domain metadata
	// and stays provider-scoped, proved by the adapter auth check instead.
	if cap.Format != "header" {
		if missing := missingRequiredDomain(cap, allowedDomains); missing != "" {
			return Capture{}, stepErr("domain", "missing-domain",
				"缺 %s 域的 cookie，请确认导出包含全部登录域", missing)
		}
	}
	return cap, nil
}

// missingRequiredDomain returns the first required domain with no cookie,
// or "" when every required domain is present.
func missingRequiredDomain(cap Capture, required []string) string {
	for _, want := range required {
		present := false
		for _, ck := range cap.Cookies {
			if domainAllowed(ck.Domain, []string{want}) {
				present = true
				break
			}
		}
		if !present {
			return want
		}
	}
	return ""
}

func domainAllowed(domain string, allowed []string) bool {
	d := strings.ToLower(strings.TrimSpace(domain))
	for _, a := range allowed {
		a = strings.ToLower(strings.TrimSpace(a))
		if d == a || d == strings.TrimPrefix(a, ".") || strings.HasSuffix(d, a) {
			return true
		}
	}
	return false
}

type jsonCookie struct {
	Name           string  `json:"name"`
	Value          string  `json:"value"`
	Domain         string  `json:"domain"`
	Path           string  `json:"path"`
	ExpirationDate float64 `json:"expirationDate"`
	Expires        float64 `json:"expires"`
}

func parseJSON(raw string) (Capture, error) {
	var arr []jsonCookie
	if strings.HasPrefix(raw, "{") {
		var obj struct {
			Cookies []jsonCookie `json:"cookies"`
		}
		if err := json.Unmarshal([]byte(raw), &obj); err != nil || len(obj.Cookies) == 0 {
			return Capture{}, stepErr("format", "bad-json", "JSON 解析失败，请粘贴 cookie JSON 数组")
		}
		arr = obj.Cookies
	} else if err := json.Unmarshal([]byte(raw), &arr); err != nil {
		return Capture{}, stepErr("format", "bad-json", "JSON 解析失败，请粘贴 cookie JSON 数组")
	}
	cap := Capture{Format: "json"}
	for _, j := range arr {
		ck := Cookie{Name: j.Name, Value: j.Value, Domain: j.Domain, Path: j.Path}
		exp := j.ExpirationDate
		if exp == 0 {
			exp = j.Expires
		}
		if exp > 0 {
			ck.Expires = time.Unix(int64(exp), 0)
		}
		cap.Cookies = append(cap.Cookies, ck)
	}
	return cap, nil
}

func parseNetscape(raw string) (Capture, error) {
	cap := Capture{Format: "netscape"}
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		line = strings.TrimPrefix(line, "#HttpOnly_")
		if strings.HasPrefix(line, "#") {
			continue
		}
		f := strings.Split(line, "\t")
		if len(f) < 7 {
			continue
		}
		ck := Cookie{Domain: f[0], Path: f[2], Name: f[5], Value: f[6]}
		if exp, err := strconv.ParseInt(strings.TrimSpace(f[4]), 10, 64); err == nil && exp > 0 {
			ck.Expires = time.Unix(exp, 0)
		}
		cap.Cookies = append(cap.Cookies, ck)
	}
	if len(cap.Cookies) == 0 {
		return Capture{}, stepErr("format", "bad-netscape", "Netscape cookies.txt 解析失败")
	}
	return cap, nil
}

func parseHeader(raw string) (Capture, error) {
	raw = strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(raw, "Cookie:"), "cookie:"))
	cap := Capture{Format: "header"}
	for _, part := range strings.Split(raw, ";") {
		name, value, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok || strings.TrimSpace(name) == "" {
			continue
		}
		cap.Cookies = append(cap.Cookies, Cookie{Name: strings.TrimSpace(name), Value: strings.TrimSpace(value)})
	}
	if len(cap.Cookies) == 0 {
		return Capture{}, stepErr("format", "bad-header", "无法识别格式，请粘贴 JSON 数组 / cookies.txt / Cookie 请求头")
	}
	return cap, nil
}

// Identity is the sanitized validation result: who the cookie belongs to.
type Identity struct {
	Email        string `json:"email,omitempty"`
	AccountID    string `json:"account_id,omitempty"`
	AuthState    string `json:"auth_state"`
	QuotaPercent *int   `json:"quota_percent,omitempty"`
	QuotaText    string `json:"quota_text,omitempty"`
}

// Attempt describes how the user completes login for a provider. Embedded
// OAuth is not offered when the provider blocks it; Instructions say so.
type Attempt struct {
	Provider     string   `json:"provider"`
	LoginURL     string   `json:"login_url"`
	Channels     []string `json:"channels"` // paste|bookmarklet|export-guide
	Instructions string   `json:"instructions"`
}

// Adapter is one provider's login specifics. Generic code never branches on
// provider fields; a new provider is a new Adapter.
type Adapter interface {
	ID() string
	Domains() []string
	StartAttempt() Attempt
	Validate(ctx context.Context, cap Capture) (Identity, error)
}

// Store persists the cookie header as vault ciphertext and returns a ref.
type Store interface {
	Put(ctx context.Context, name, username, secret string, hosts []string) (string, error)
}

// AccountRef is what the consumer daemon receives: a ref, never a cookie.
type AccountRef struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
	Email    string `json:"email,omitempty"`
	CredRef  string `json:"cred_ref"`
}

// Injector hands the ref to the consumer (account-node daemon / broker).
type Injector interface {
	Inject(ctx context.Context, ref AccountRef) error
}

// Canary proves the injected account works end to end.
type Canary interface {
	Check(ctx context.Context, id string) (Identity, error)
}

// Result is the sanitized flow outcome shown to the user.
type Result struct {
	ID           string `json:"id"`
	Provider     string `json:"provider"`
	Email        string `json:"email,omitempty"`
	AuthState    string `json:"auth_state"`
	QuotaPercent *int   `json:"quota_percent,omitempty"`
	QuotaText    string `json:"quota_text,omitempty"`
	CredRef      string `json:"cred_ref"`
	Canary       string `json:"canary"` // pass|unknown
	Format       string `json:"format"`
	Channel      string `json:"channel"`
}

// Flow runs capture -> validate -> store(vault) -> inject(ref) -> canary.
type Flow struct {
	Adapter  Adapter
	Store    Store
	Injector Injector
	Canary   Canary
	Now      func() time.Time
}

func (f Flow) Run(ctx context.Context, raw, channel string) (Result, error) {
	now := time.Now()
	if f.Now != nil {
		now = f.Now()
	}
	if channel == "" {
		channel = "paste"
	}
	cap, err := ParseCapture(raw, f.Adapter.Domains(), now)
	if err != nil {
		return Result{}, err
	}
	id, err := f.Adapter.Validate(ctx, cap)
	if err != nil {
		return Result{}, err
	}
	seed := id.Email
	if seed == "" {
		seed = id.AccountID
	}
	sum := sha256.Sum256([]byte(f.Adapter.ID() + "|" + seed))
	short := hex.EncodeToString(sum[:])[:12]
	name := "login/" + f.Adapter.ID() + "/" + short
	ref, err := f.Store.Put(ctx, name, id.Email, cap.Header(), f.Adapter.Domains())
	if err != nil {
		return Result{}, stepErr("store", "vault", "入 vault 失败：%v", err)
	}
	acctID := f.Adapter.ID() + "-" + short
	if err := f.Injector.Inject(ctx, AccountRef{ID: acctID, Provider: f.Adapter.ID(), Email: id.Email, CredRef: ref}); err != nil {
		return Result{}, stepErr("inject", "daemon", "注入 daemon 失败：%v", err)
	}
	res := Result{ID: acctID, Provider: f.Adapter.ID(), Email: id.Email, AuthState: id.AuthState,
		QuotaPercent: id.QuotaPercent, QuotaText: id.QuotaText, CredRef: ref,
		Canary: "unknown", Format: cap.Format, Channel: channel}
	if f.Canary != nil {
		live, err := f.Canary.Check(ctx, acctID)
		if err != nil {
			// An auth-shaped canary failure means the stored cookie is
			// expired/revoked: mark needs_auth, never keep showing the
			// validate-time online state. The row stays for re-paste
			// rotation; other failures stay unknown, not fake-alive.
			if isAuthFailure(err) {
				res.AuthState = "needs_auth"
			} else if res.AuthState == "online" {
				res.AuthState = "unknown"
			}
			return res, stepErr("canary", "failed", "canary 未通过：%v", err)
		}
		res.Canary = "pass"
		if live.AuthState != "" {
			res.AuthState = live.AuthState
		}
		if live.QuotaPercent != nil {
			res.QuotaPercent = live.QuotaPercent
		}
		if live.QuotaText != "" {
			res.QuotaText = live.QuotaText
		}
		if res.Email == "" {
			res.Email = live.Email
		}
	}
	return res, nil
}

func isAuthFailure(err error) bool {
	msg := strings.ToLower(err.Error())
	for _, marker := range []string{"needs_auth", "401", "403", "unauthorized", "forbidden", "expired", "过期"} {
		if strings.Contains(msg, marker) {
			return true
		}
	}
	return false
}

// Bookmarklet returns the minimal capture bookmarklet: it copies
// document.cookie to the clipboard on the provider page; the user pastes it
// into dash. It performs no network request, so the cookie never leaves the
// browser except through the user's own paste. Boundary: HttpOnly cookies
// are invisible to document.cookie, so this channel alone cannot capture a
// full session for providers that mark session cookies HttpOnly; the export
// guide channel covers that case.
func Bookmarklet() string {
	return "javascript:void(navigator.clipboard.writeText(document.cookie).then(function(){alert('cookie 已复制，回 dash 粘贴（HttpOnly cookie 读不到，缺失时用导出指引）')}))"
}
