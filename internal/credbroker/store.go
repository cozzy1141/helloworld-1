package credbroker

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Lifecycle limits from the design doc §4.4. They are enforced at issue time
// so a caller cannot ask for a "day pass".
const (
	DefaultTTL    = 30 * time.Minute
	MaxTokenTTL   = 4 * time.Hour
	DefaultMaxTTL = 8 * time.Hour
	MaxTokenLife  = 8 * time.Hour
	MinTokenTTL   = time.Minute
)

// IssueInput is what acp-remote would pass over the unix socket. The grant set
// is the pre-authorization decision and is immutable for the token's life.
type IssueInput struct {
	Trace   string
	Session string
	Lane    string
	Backend string
	Lease   string
	Repo    string
	TTL     time.Duration
	MaxTTL  time.Duration
	Grants  []Grant
}

// ErrNotFound is returned by Lookup/Revoke when the token or binding is unknown.
var ErrNotFound = errors.New("cred-broker: not found")

// Store holds capability records. Only sha256(token) is kept on disk.
//
// Persistence is a 0600 JSON file written via temp-file + rename, same
// atomic-replace discipline as the existing claim/nonce stores. The POC is a
// single process, so the mutex is the only concurrency control needed.
type Store struct {
	mu    sync.Mutex
	nowMu sync.RWMutex
	path  string
	now   func() time.Time
	caps  map[string]*Capability // token sha256 -> record
	dirty bool
}

type storeFile struct {
	Version      int           `json:"version"`
	Capabilities []*Capability `json:"capabilities"`
}

// OpenStore loads (or creates) the capability file. An empty path keeps the
// store memory-only, which is what the tests use.
func OpenStore(path string) (*Store, error) {
	s := &Store{path: path, now: time.Now, caps: map[string]*Capability{}}
	if path == "" {
		return s, nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("cred-broker: state dir: %w", err)
	}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, fmt.Errorf("cred-broker: read capability store: %w", err)
	}
	var f storeFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, fmt.Errorf("cred-broker: parse capability store: %w", err)
	}
	for _, c := range f.Capabilities {
		if c == nil || c.TokenSHA256 == "" {
			continue
		}
		if c.Status == "" {
			c.Status = StatusActive
		}
		if c.Audience == "" {
			c.Audience = "lane"
		}
		s.caps[c.TokenSHA256] = c
	}
	return s, nil
}

// SetClock is for tests only. The clock is swapped under its own lock because
// the data plane reads it from HTTP goroutines.
func (s *Store) SetClock(f func() time.Time) {
	s.nowMu.Lock()
	s.now = f
	s.nowMu.Unlock()
}

// clock reads the current time source safely.
func (s *Store) clock() time.Time {
	s.nowMu.RLock()
	f := s.now
	s.nowMu.RUnlock()
	if f == nil {
		return time.Now()
	}
	return f()
}

// Issue mints a new capability and returns the plaintext token exactly once.
func (s *Store) Issue(in IssueInput) (string, *Capability, error) {
	if len(in.Grants) == 0 {
		return "", nil, fmt.Errorf("cred-broker: issue without grants")
	}
	for _, g := range in.Grants {
		if strings.TrimSpace(g.Entry) == "" || len(g.Ops) == 0 {
			return "", nil, fmt.Errorf("cred-broker: grant needs entry and ops")
		}
		for _, op := range g.Ops {
			if op != OpFetch && op != OpPush {
				return "", nil, fmt.Errorf("cred-broker: unknown op %q", op)
			}
		}
		if containsOp(g.Ops, OpPush) && !g.Force && len(g.RefAllow) == 0 {
			// push without ref_allow would authorize nothing; fail at issue
			// time instead of at push time.
			return "", nil, fmt.Errorf("cred-broker: push grant for %q needs ref_allow", g.Entry)
		}
	}
	ttl := in.TTL
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	if ttl < MinTokenTTL || ttl > MaxTokenTTL {
		return "", nil, fmt.Errorf("cred-broker: ttl %s outside [%s,%s]", ttl, MinTokenTTL, MaxTokenTTL)
	}
	maxTTL := in.MaxTTL
	if maxTTL <= 0 {
		maxTTL = DefaultMaxTTL
	}
	if maxTTL < ttl || maxTTL > MaxTokenLife {
		return "", nil, fmt.Errorf("cred-broker: max_ttl %s outside [ttl,%s]", maxTTL, MaxTokenLife)
	}

	token, sum, err := newToken()
	if err != nil {
		return "", nil, err
	}
	now := s.clock().UTC()
	c := &Capability{
		ID:           sum[:12],
		TokenSHA256:  sum,
		Trace:        in.Trace,
		Session:      in.Session,
		Lane:         in.Lane,
		Backend:      in.Backend,
		Lease:        in.Lease,
		Repo:         strings.TrimPrefix(strings.TrimSpace(in.Repo), "/"),
		Grants:       cloneGrants(in.Grants),
		IssuedAt:     now,
		ExpiresAt:    now.Add(ttl),
		MaxExpiresAt: now.Add(maxTTL),
		Status:       StatusActive,
		Audience:     "lane",
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.caps[sum] = c
	if err := s.saveLocked(); err != nil {
		delete(s.caps, sum)
		return "", nil, err
	}
	return token, c.Clone(), nil
}

// Lookup resolves a plaintext token to its record.
func (s *Store) Lookup(token string) (*Capability, error) {
	if strings.TrimSpace(token) == "" {
		return nil, ErrNotFound
	}
	sum := tokenSHA256(token)
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.caps[sum]
	if !ok {
		return nil, ErrNotFound
	}
	return c.Clone(), nil
}

// AuthorizeOp resolves the token and applies the gate without the ref
// dimension (used for the receive-pack advertisement).
func (s *Store) AuthorizeOp(token, entry, repo, op string) (*Capability, *Denial) {
	c, err := s.Lookup(token)
	if err != nil {
		if strings.TrimSpace(token) == "" {
			return nil, &Denial{Code: CodeTokenMissing, Entry: entry, Op: op, Hint: "no bearer token"}
		}
		return nil, &Denial{Code: CodeTokenMissing, Entry: entry, Op: op, Hint: "unknown token"}
	}
	if d := c.AuthorizeOp(s.clock(), entry, repo, op); d != nil {
		return c, d
	}
	return c, nil
}

// Authorize resolves the token and applies the policy gate.
func (s *Store) Authorize(token, entry, repo, op, ref string) (*Capability, *Denial) {
	c, err := s.Lookup(token)
	if err != nil {
		if strings.TrimSpace(token) == "" {
			return nil, &Denial{Code: CodeTokenMissing, Entry: entry, Op: op, Hint: "no bearer token"}
		}
		return nil, &Denial{Code: CodeTokenMissing, Entry: entry, Op: op, Hint: "unknown token"}
	}
	if d := c.Authorize(s.clock(), entry, repo, op, ref); d != nil {
		return c, d
	}
	return c, nil
}

// Revoke marks one token revoked. Revoking twice is not an error.
func (s *Store) Revoke(token, reason string) (*Capability, error) {
	if strings.TrimSpace(token) == "" {
		return nil, ErrNotFound
	}
	sum := tokenSHA256(token)
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.caps[sum]
	if !ok {
		return nil, ErrNotFound
	}
	s.revokeLocked(c, reason)
	if err := s.saveLocked(); err != nil {
		return nil, err
	}
	return c.Clone(), nil
}

// RevokeByTrace / RevokeByLease are the batch revocations: turn end and
// executor-death respectively. Both are idempotent and return how many records
// changed state.
func (s *Store) RevokeByTrace(trace, reason string) (int, error) {
	return s.revokeMatching(reason, func(c *Capability) bool { return c.Trace == trace })
}

func (s *Store) RevokeByLease(lease, reason string) (int, error) {
	return s.revokeMatching(reason, func(c *Capability) bool { return c.Lease == lease })
}

func (s *Store) revokeMatching(reason string, match func(*Capability) bool) (int, error) {
	if len(reason) == 0 {
		return 0, fmt.Errorf("cred-broker: revoke needs a reason")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, c := range s.caps {
		if c.Status == StatusRevoked || !match(c) {
			continue
		}
		s.revokeLocked(c, reason)
		n++
	}
	if n == 0 {
		return 0, nil
	}
	if err := s.saveLocked(); err != nil {
		return 0, err
	}
	return n, nil
}

func (s *Store) revokeLocked(c *Capability, reason string) {
	c.Status = StatusRevoked
	c.RevokedAt = s.clock().UTC()
	c.RevokeReason = reason
}

// Renew slides the expiry from now (never from the old expiry, per the Vault
// lease semantics recorded in the OSS report §2.3) and never past the hard cap.
// It cannot change scope; that requires a revoke + reissue.
func (s *Store) Renew(token string, ttl time.Duration) (*Capability, error) {
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	if ttl > MaxTokenTTL {
		return nil, fmt.Errorf("cred-broker: renew ttl %s exceeds %s", ttl, MaxTokenTTL)
	}
	sum := tokenSHA256(token)
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.caps[sum]
	if !ok {
		return nil, ErrNotFound
	}
	now := s.clock().UTC()
	if d := c.active(now); d != nil {
		return nil, d
	}
	next := now.Add(ttl)
	if next.After(c.MaxExpiresAt) {
		return nil, &Denial{Code: CodeTokenExpired, Scope: tokenIDOf(c), Hint: "renew would pass the hard cap"}
	}
	c.ExpiresAt = next
	c.RenewCount++
	if err := s.saveLocked(); err != nil {
		return nil, err
	}
	return c.Clone(), nil
}

// List returns all records, newest first, for the admin plane.
func (s *Store) List() []*Capability {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]*Capability, 0, len(s.caps))
	for _, c := range s.caps {
		out = append(out, c.Clone())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].IssuedAt.After(out[j].IssuedAt) })
	return out
}

func (s *Store) saveLocked() error {
	if s.path == "" {
		return nil
	}
	f := storeFile{Version: 1, Capabilities: make([]*Capability, 0, len(s.caps))}
	for _, c := range s.caps {
		f.Capabilities = append(f.Capabilities, c)
	}
	sort.Slice(f.Capabilities, func(i, j int) bool {
		return f.Capabilities[i].IssuedAt.Before(f.Capabilities[j].IssuedAt)
	})
	raw, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return fmt.Errorf("cred-broker: marshal capability store: %w", err)
	}
	dir := filepath.Dir(s.path)
	tmp, err := os.CreateTemp(dir, ".capabilities-*.tmp")
	if err != nil {
		return fmt.Errorf("cred-broker: temp capability store: %w", err)
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return fmt.Errorf("cred-broker: chmod capability temp: %w", err)
	}
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return fmt.Errorf("cred-broker: write capability store: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return fmt.Errorf("cred-broker: sync capability store: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("cred-broker: close capability store: %w", err)
	}
	if err := os.Rename(name, s.path); err != nil {
		return fmt.Errorf("cred-broker: rename capability store: %w", err)
	}
	return nil
}

// Clone returns a value copy so callers cannot mutate the store's record.
func (c *Capability) Clone() *Capability {
	cp := *c
	cp.Grants = cloneGrants(c.Grants)
	return &cp
}

func cloneGrants(in []Grant) []Grant {
	out := make([]Grant, len(in))
	for i, g := range in {
		out[i] = g
		out[i].Ops = append([]string(nil), g.Ops...)
		out[i].RefAllow = append([]string(nil), g.RefAllow...)
		out[i].RefDeny = append([]string(nil), g.RefDeny...)
	}
	return out
}

func tokenIDOf(c *Capability) string { return c.ID }
