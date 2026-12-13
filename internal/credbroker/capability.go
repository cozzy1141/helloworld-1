package credbroker

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"strings"
	"time"
)

// Operations a grant can authorize. git is the only data plane in the POC.
const (
	OpFetch = "fetch"
	OpPush  = "push"
)

// Capability status values. "expired" is derived on read, never persisted as
// a transition, so a clock skew cannot permanently burn a token.
const (
	StatusActive  = "active"
	StatusRevoked = "revoked"
)

// DenialCode mirrors the design doc §2.4 code column. Every denial carries
// one of these so an agent can tell "policy refused this ref" apart from
// "this token is gone" (401) and stop retrying the wrong thing.
type DenialCode string

const (
	CodeTokenMissing    DenialCode = "token-missing"
	CodeTokenExpired    DenialCode = "token-expired"
	CodeTokenRevoked    DenialCode = "token-revoked"
	CodeEntryNotAllowed DenialCode = "entry-not-authorized"
	CodeOpNotAuthorized DenialCode = "op-not-authorized"
	CodeScopeExceeded   DenialCode = "scope-exceeded"
	CodeProtectedRef    DenialCode = "protected-ref"
	CodeNonFastForward  DenialCode = "non-fast-forward"
	CodeRepoNotAllowed  DenialCode = "repo-not-allowed"
	CodeDeleteDenied    DenialCode = "delete-denied"
	CodeBadRequest      DenialCode = "bad-request"
	CodeAuditDown       DenialCode = "audit-unavailable"
)

// Denial is a policy refusal. It carries no secret and no request body, only
// the coordinates needed to act on the refusal.
type Denial struct {
	Code  DenialCode
	Entry string
	Op    string
	Scope string
	Hint  string
}

func (d *Denial) Error() string {
	var b strings.Builder
	b.WriteString("cred-denied code=")
	b.WriteString(string(d.Code))
	if d.Entry != "" {
		b.WriteString(" entry=" + d.Entry)
	}
	if d.Op != "" {
		b.WriteString(" op=" + d.Op)
	}
	if d.Scope != "" {
		b.WriteString(" scope=" + d.Scope)
	}
	if d.Hint != "" {
		b.WriteString(" hint=" + d.Hint)
	}
	return b.String()
}

// Is lets callers do errors.Is(err, ErrDenied).
func (d *Denial) Is(target error) bool { return target == ErrDenied }

// ErrDenied is the sentinel behind every *Denial.
var ErrDenied = fmt.Errorf("cred-denied")

// Grant is one (entry, ops, ref-pattern) tuple inside a capability. It holds
// references only: never a credential value, never a credential version.
type Grant struct {
	Entry    string   `json:"entry"`
	Ops      []string `json:"ops"`
	RefAllow []string `json:"ref_allow,omitempty"`
	RefDeny  []string `json:"ref_deny,omitempty"`
	Force    bool     `json:"force"`
	Delete   bool     `json:"delete"`
}

// Capability is the server-side record of one issued token. The plaintext
// token exists only in the issue response; here we keep its SHA-256.
type Capability struct {
	ID           string    `json:"id"` // first 12 hex of TokenSHA256
	TokenSHA256  string    `json:"token_sha256"`
	Trace        string    `json:"trace"`
	Session      string    `json:"session,omitempty"`
	Lane         string    `json:"lane,omitempty"`
	Backend      string    `json:"backend,omitempty"`
	Lease        string    `json:"lease,omitempty"`
	Repo         string    `json:"repo"`
	Grants       []Grant   `json:"grants"`
	IssuedAt     time.Time `json:"issued_at"`
	ExpiresAt    time.Time `json:"expires_at"`
	MaxExpiresAt time.Time `json:"max_expires_at"`
	RenewCount   int       `json:"renew_count"`
	Status       string    `json:"status"`
	RevokedAt    time.Time `json:"revoked_at,omitempty"`
	RevokeReason string    `json:"revoke_reason,omitempty"`
	Audience     string    `json:"aud"` // always "lane"; the admin plane has no token audience
}

// protectedPushRefs are refused for push no matter what a grant says. This is
// deliberate defence in depth: even a wrongly issued grant cannot fast-forward
// an integration branch.
var protectedPushRefs = []string{
	"refs/heads/main",
	"refs/heads/master",
	"refs/heads/beta",
}

// protectedPush returns the hard-coded protected ref hit, if any.
func protectedPush(ref string) bool {
	for _, p := range protectedPushRefs {
		if ref == p {
			return true
		}
	}
	return false
}

// matchRef matches a ref against a grant pattern. '*' matches any run of
// characters (including '/', so refs/heads/fix/* also covers fix/a/b), '?'
// matches one character. Patterns are matched exactly otherwise; an empty
// pattern matches nothing.
func matchRef(pattern, ref string) bool {
	p := strings.TrimSpace(pattern)
	if p == "" || ref == "" {
		return false
	}
	if p == ref {
		return true
	}
	return globMatch(p, ref)
}

func globMatch(p, s string) bool {
	// Iterative glob with single-star backtracking; '?' matches one byte.
	pi, si := 0, 0
	star, mark := -1, 0
	for si < len(s) {
		switch {
		case pi < len(p) && (p[pi] == '?' || p[pi] == s[si]):
			pi++
			si++
		case pi < len(p) && p[pi] == '*':
			star = pi
			mark = si
			pi++
		case star >= 0:
			pi = star + 1
			mark++
			si = mark
		default:
			return false
		}
	}
	for pi < len(p) && p[pi] == '*' {
		pi++
	}
	return pi == len(p)
}

func containsOp(ops []string, op string) bool {
	for _, o := range ops {
		if strings.EqualFold(strings.TrimSpace(o), op) {
			return true
		}
	}
	return false
}

// grant returns the grant for an exact entry name, or nil.
func (c *Capability) grant(entry string) *Grant {
	for i := range c.Grants {
		if c.Grants[i].Entry == entry {
			return &c.Grants[i]
		}
	}
	return nil
}

// active reports whether the record may be used at now. Expiry is checked
// before revocation so the audit gets the more precise answer, but both are
// permanent for that token.
func (c *Capability) active(now time.Time) *Denial {
	if c.Status == StatusRevoked {
		return &Denial{Code: CodeTokenRevoked, Hint: "capability was revoked"}
	}
	if now.After(c.ExpiresAt) {
		return &Denial{Code: CodeTokenExpired, Hint: "capability ttl elapsed"}
	}
	if now.After(c.MaxExpiresAt) {
		return &Denial{Code: CodeTokenExpired, Hint: "capability hard cap reached"}
	}
	return nil
}

// AuthorizeOp is the policy gate without the ref dimension: token → entry →
// operation → repo. The relay uses it for the read-only receive-pack
// advertisement (GET info/refs?service=git-receive-pack), which carries no
// ref to judge.
func (c *Capability) AuthorizeOp(now time.Time, entry, repo, op string) *Denial {
	if d := c.active(now); d != nil {
		return d
	}
	g := c.grant(entry)
	if g == nil {
		return &Denial{Code: CodeEntryNotAllowed, Entry: entry, Op: op, Hint: "entry is not in this capability"}
	}
	if !containsOp(g.Ops, op) {
		return &Denial{Code: CodeOpNotAuthorized, Entry: entry, Op: op, Hint: "operation is not granted for this entry"}
	}
	if repo != "" && c.Repo != "" && !strings.EqualFold(repo, c.Repo) {
		return &Denial{Code: CodeRepoNotAllowed, Entry: entry, Op: op, Scope: repo,
			Hint: "capability is bound to a different repository"}
	}
	return nil
}

// Authorize is the single policy gate used by the git relay: token → entry →
// operation → repo → ref. Any dimension failing produces a Denial that names
// that dimension. It never consults an approval loop; the grant set was
// decided when the token was issued (pre-authorization).
func (c *Capability) Authorize(now time.Time, entry, repo, op, ref string) *Denial {
	if d := c.AuthorizeOp(now, entry, repo, op); d != nil {
		return d
	}
	if op != OpPush {
		return nil
	}
	g := c.grant(entry) // non-nil: AuthorizeOp already checked it
	if ref == "" {
		return &Denial{Code: CodeBadRequest, Entry: entry, Op: op, Hint: "push without a ref"}
	}
	if protectedPush(ref) {
		return &Denial{Code: CodeProtectedRef, Entry: entry, Op: op, Scope: ref,
			Hint: "integration branch is protected"}
	}
	for _, pat := range g.RefDeny {
		if matchRef(pat, ref) {
			return &Denial{Code: CodeProtectedRef, Entry: entry, Op: op, Scope: ref,
				Hint: "ref matches ref_deny"}
		}
	}
	if !matchAnyRef(g.RefAllow, ref) {
		return &Denial{Code: CodeScopeExceeded, Entry: entry, Op: op, Scope: ref,
			Hint: "ref is outside ref_allow"}
	}
	return nil
}

func matchAnyRef(patterns []string, ref string) bool {
	for _, p := range patterns {
		if matchRef(p, ref) {
			return true
		}
	}
	return false
}

// DefaultGrants is the保守 default pre-authorization: read everything in the
// bound repo, write only lane branches (fix/*, feat/*), never integration
// refs, never force, never delete.
func DefaultGrants(entry string) []Grant {
	return []Grant{{
		Entry:    entry,
		Ops:      []string{OpFetch, OpPush},
		RefAllow: []string{"refs/heads/fix/*", "refs/heads/feat/*"},
		RefDeny:  []string{"refs/heads/main", "refs/heads/master", "refs/heads/beta"},
		Force:    false,
		Delete:   false,
	}}
}

// newToken returns (plaintext, sha256hex). 32 bytes of entropy from crypto/rand.
func newToken() (string, string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", "", fmt.Errorf("cred-broker: token entropy: %w", err)
	}
	token := "cbt_" + base64.RawURLEncoding.EncodeToString(raw)
	sum := sha256.Sum256([]byte(token))
	return token, hex.EncodeToString(sum[:]), nil
}

// tokenSHA256 is the only thing derived from a plaintext token that the
// broker keeps: a lookup key that cannot be replayed.
func tokenSHA256(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}
