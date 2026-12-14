package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/stickland1101/bridge/internal/credbroker"
	"github.com/stickland1101/bridge/internal/preflight"
)

// Stage4 dispatch-time credential wiring.
//
// Default OFF: with no BRIDGE_CRED_DISPATCH the runner never creates a client,
// never reads a declaration and never appends an environment variable. The
// existing lane credential path is untouched.
//
// When explicitly enabled, the only injection point is right before buildArgv
// uploads the 0600 env file. The lane gets BRIDGE_CRED_* (a short-lived
// capability plus broker URL), never an upstream credential. Settlement,
// cancellation and process exit revoke the capability.

const (
	envCredDispatch          = "BRIDGE_CRED_DISPATCH"
	envCredAdminSocket       = "BRIDGE_CRED_ADMIN_SOCKET"
	envCredBrokerURL         = "BRIDGE_CRED_URL"
	envCredDeclaration       = "BRIDGE_CRED_DECLARATION"
	envCredDeclarationFile   = "BRIDGE_CRED_DECLARATION_FILE"
	envCredTTLSeconds        = "BRIDGE_CRED_TTL_S"
	envCredMaxTTLSeconds     = "BRIDGE_CRED_MAX_TTL_S"
	envCredRepo              = "BRIDGE_CRED_REPO"
	credDispatchMaxDeclBytes = 1 << 20

	// Stage7: how the dispatch path obtains its capability. "" and "issue"
	// keep the Stage4 behaviour (one fresh capability per dispatch). "lease"
	// reuses the lease capability from a 0600 token file (share on the lease's
	// own lane, one-hop derive for another lane).
	envCredDispatchMode   = "BRIDGE_CRED_DISPATCH_MODE"
	envCredLeaseTokenFile = "BRIDGE_CRED_LEASE_TOKEN_FILE"

	credDispatchModeIssue = "issue"
	credDispatchModeLease = "lease"
)

type dispatchDeclaration struct {
	Kind       string             `json:"kind,omitempty"`
	Repo       string             `json:"repo,omitempty"`
	TTLSeconds int                `json:"ttl_s,omitempty"`
	MaxTTL     int                `json:"max_ttl_s,omitempty"`
	Grants     []credbroker.Grant `json:"grants"`
}

type credDispatchConfig struct {
	AdminSocket string
	BrokerURL   string
	Spec        credbroker.DispatchSpec
	// Mode is credDispatchModeIssue (default) or credDispatchModeLease.
	Mode string
	// LeaseTokenFile is the 0600 file holding the parent lease capability when
	// Mode is "lease". It is re-read on every dispatch so a rotated lease
	// token takes effect without restarting the runner.
	LeaseTokenFile string
}

// credDispatchLeaseMode reports whether the lease-reuse wiring is selected.
func (c credDispatchConfig) credDispatchLeaseMode() bool { return c.Mode == credDispatchModeLease }

// parseCredDispatchConfig is pure so the default-off behavior is testable
// without touching the process environment.
func parseCredDispatchConfig(getenv func(string) string) (credDispatchConfig, error) {
	raw := strings.TrimSpace(getenv(envCredDispatch))
	if raw == "" {
		return credDispatchConfig{}, nil
	}
	on, err := parseOnOff(raw)
	if err != nil {
		return credDispatchConfig{}, fmt.Errorf("%s: %w", envCredDispatch, err)
	}
	if !on {
		return credDispatchConfig{}, nil
	}
	socket := strings.TrimSpace(getenv(envCredAdminSocket))
	if socket == "" {
		return credDispatchConfig{}, fmt.Errorf("%s=on but %s is empty", envCredDispatch, envCredAdminSocket)
	}
	brokerURL := strings.TrimSpace(getenv(envCredBrokerURL))
	if brokerURL == "" {
		return credDispatchConfig{}, fmt.Errorf("%s=on but %s is empty", envCredDispatch, envCredBrokerURL)
	}
	u, err := url.Parse(brokerURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return credDispatchConfig{}, fmt.Errorf("%s must be an http(s) URL", envCredBrokerURL)
	}

	var decl dispatchDeclaration
	if p := strings.TrimSpace(getenv(envCredDeclarationFile)); p != "" {
		raw, err := os.ReadFile(p)
		if err != nil {
			return credDispatchConfig{}, fmt.Errorf("read %s: %w", envCredDeclarationFile, err)
		}
		if len(raw) > credDispatchMaxDeclBytes {
			return credDispatchConfig{}, fmt.Errorf("%s is larger than %d bytes", envCredDeclarationFile, credDispatchMaxDeclBytes)
		}
		if err := json.Unmarshal(raw, &decl); err != nil {
			return credDispatchConfig{}, fmt.Errorf("parse %s: %w", envCredDeclarationFile, err)
		}
	} else {
		raw := strings.TrimSpace(getenv(envCredDeclaration))
		if raw == "" {
			return credDispatchConfig{}, fmt.Errorf("%s=on but no declaration (%s or %s)", envCredDispatch, envCredDeclaration, envCredDeclarationFile)
		}
		if len(raw) > credDispatchMaxDeclBytes {
			return credDispatchConfig{}, fmt.Errorf("%s is larger than %d bytes", envCredDeclaration, credDispatchMaxDeclBytes)
		}
		if err := json.Unmarshal([]byte(raw), &decl); err != nil {
			return credDispatchConfig{}, fmt.Errorf("parse %s: %w", envCredDeclaration, err)
		}
	}

	ttl, err := envSeconds(getenv, envCredTTLSeconds, decl.TTLSeconds)
	if err != nil {
		return credDispatchConfig{}, err
	}
	maxTTL, err := envSeconds(getenv, envCredMaxTTLSeconds, decl.MaxTTL)
	if err != nil {
		return credDispatchConfig{}, err
	}
	repo := strings.TrimSpace(getenv(envCredRepo))
	if repo == "" {
		repo = strings.TrimSpace(decl.Repo)
	}
	spec := credbroker.DispatchSpec{
		Repo: repo, Kind: strings.TrimSpace(decl.Kind),
		TTL: ttl, MaxTTL: maxTTL, Grants: decl.Grants,
	}

	mode := strings.ToLower(strings.TrimSpace(getenv(envCredDispatchMode)))
	switch mode {
	case "", credDispatchModeIssue:
		mode = credDispatchModeIssue
	case credDispatchModeLease:
	default:
		return credDispatchConfig{}, fmt.Errorf("%s must be %q or %q (got %q)",
			envCredDispatchMode, credDispatchModeIssue, credDispatchModeLease, mode)
	}
	leaseTokenFile := strings.TrimSpace(getenv(envCredLeaseTokenFile))
	if mode == credDispatchModeLease {
		// Lease mode: grants are optional (empty inherits the lease's set).
		if len(decl.Grants) > 0 {
			if err := spec.Validate(); err != nil {
				return credDispatchConfig{}, err
			}
		}
		if leaseTokenFile == "" {
			return credDispatchConfig{}, fmt.Errorf("%s=%s but %s is empty",
				envCredDispatchMode, credDispatchModeLease, envCredLeaseTokenFile)
		}
		if !filepath.IsAbs(leaseTokenFile) {
			return credDispatchConfig{}, fmt.Errorf("%s must be an absolute path", envCredLeaseTokenFile)
		}
		// Validate the file now so a misconfigured runner fails before the
		// first dispatch; the token itself is re-read per dispatch.
		if _, err := readLeaseTokenFile(leaseTokenFile); err != nil {
			return credDispatchConfig{}, err
		}
	} else if leaseTokenFile != "" {
		return credDispatchConfig{}, fmt.Errorf("%s is only valid with %s=%s",
			envCredLeaseTokenFile, envCredDispatchMode, credDispatchModeLease)
	} else if err := spec.Validate(); err != nil {
		return credDispatchConfig{}, err
	}
	return credDispatchConfig{
		AdminSocket: socket, BrokerURL: brokerURL, Spec: spec,
		Mode: mode, LeaseTokenFile: leaseTokenFile,
	}, nil
}

// readLeaseTokenFile reads the parent lease capability from a 0600 regular
// file. The token is never accepted from argv or from a world-readable file:
// it grants the whole lease's scope.
func readLeaseTokenFile(path string) (string, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return "", fmt.Errorf("lease token file: %w", err)
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("lease token file must not be a symlink")
	}
	if !fi.Mode().IsRegular() {
		return "", fmt.Errorf("lease token file is not a regular file")
	}
	if perm := fi.Mode().Perm(); perm&0o077 != 0 {
		return "", fmt.Errorf("lease token file mode %04o is not 0600", perm)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("lease token file: %w", err)
	}
	tok := strings.TrimSpace(string(raw))
	if tok == "" {
		return "", fmt.Errorf("lease token file is empty")
	}
	if strings.ContainsAny(tok, " \t\r\n") {
		return "", fmt.Errorf("lease token file must hold exactly one token")
	}
	return tok, nil
}

func parseOnOff(raw string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true, nil
	case "0", "false", "no", "off":
		return false, nil
	default:
		return false, fmt.Errorf("want on/off (got %q)", raw)
	}
}

func envSeconds(getenv func(string) string, key string, fallback int) (time.Duration, error) {
	raw := strings.TrimSpace(getenv(key))
	if raw == "" {
		if fallback <= 0 {
			return 0, nil
		}
		return time.Duration(fallback) * time.Second, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("%s must be a non-negative integer", key)
	}
	return time.Duration(n) * time.Second, nil
}

// credDispatchIssuer owns the admin client and the currently active handle.
// One lane has at most one capability at a time; a migration reissues for the
// new lease and revokes the old one.
type credDispatchIssuer struct {
	cfg    credDispatchConfig
	client *credbroker.AdminClient
	logf   func(string, ...any)

	mu     sync.Mutex
	active *credbroker.DispatchHandle
	err    error
	warn   sync.Once
}

func newCredDispatchIssuer(getenv func(string) string, envFile bool, logf func(string, ...any)) *credDispatchIssuer {
	cfg, err := parseCredDispatchConfig(getenv)
	if err != nil {
		return &credDispatchIssuer{err: err, logf: logf}
	}
	if cfg.AdminSocket == "" && cfg.BrokerURL == "" {
		return nil // default off
	}
	iss := &credDispatchIssuer{cfg: cfg, client: credbroker.NewAdminClient(cfg.AdminSocket), logf: logf}
	if !envFile {
		// The capability is a secret-shaped value. Without the env-file path
		// buildArgv would put it in argv, so refuse to inject rather than leak.
		iss.err = fmt.Errorf("dispatch credential needs -env-file so the token stays out of argv")
	}
	return iss
}

func (r *acpRunner) currentDispatchExternalID() string {
	r.dispatchMu.Lock()
	defer r.dispatchMu.Unlock()
	return strings.TrimSpace(r.dispatchExternalID)
}

// issueDispatchCredential returns baseEnv with BRIDGE_CRED_* appended. A
// broker/declaration failure is logged and the session continues without a
// capability, matching the design's "issuance failure never blocks a lane".
func (r *acpRunner) issueDispatchCredential(ctx context.Context, target preflight.Target, baseEnv []string) []string {
	out, h := r.issueDispatchCredentialHandle(ctx, target, baseEnv)
	if h != nil {
		r.credDispatch.replace(h, r.credDispatch.logf, r.cfg.trace)
	}
	return out
}

// issueDispatchCredentialHandle issues without replacing the active handle.
// Migration uses this so a failed env upload cannot revoke the capability of
// the lease that is still serving the session; it commits the new handle only
// after buildArgv has actually uploaded the new env file.
func (r *acpRunner) issueDispatchCredentialHandle(ctx context.Context, target preflight.Target, baseEnv []string) ([]string, *credbroker.DispatchHandle) {
	d := r.credDispatch
	if d == nil {
		return baseEnv, nil
	}
	if d.err != nil {
		d.warn.Do(func() { d.logf("CRED-DISPATCH-OFF trace=%s err=%v", r.cfg.trace, d.err) })
		return baseEnv, nil
	}
	spec := d.cfg.Spec
	spec.Trace = r.cfg.trace
	spec.Lane = strings.TrimSpace(r.cfg.lane)
	if spec.Lane == "" {
		spec.Lane = r.cfg.trace
	}
	spec.Backend = target.Backend.Name
	spec.Lease = strings.TrimSpace(target.Lease.ID)
	if spec.Lease == "" {
		spec.Lease = strings.TrimSpace(target.Lease.Backend)
	}
	spec.Session = r.currentDispatchExternalID()

	var (
		h   *credbroker.DispatchHandle
		err error
	)
	if d.cfg.credDispatchLeaseMode() {
		// Stage7: reuse the lease capability instead of minting a new one.
		// Same lane ⇒ the lease token itself; other lane ⇒ one-hop child.
		parent, perr := readLeaseTokenFile(d.cfg.LeaseTokenFile)
		if perr != nil {
			d.logf("CRED-DISPATCH-LEASE-ERR trace=%s backend=%s lease=%s err=%v",
				r.cfg.trace, spec.Backend, spec.Lease, perr)
			return baseEnv, nil
		}
		h, err = d.client.DeriveFromLease(ctx, parent, spec)
	} else {
		h, err = d.client.Issue(ctx, spec)
	}
	if err != nil {
		// Never log the declaration body: it may contain URLs, and the broker
		// is the only component allowed to see the entry configuration.
		d.logf("CRED-DISPATCH-ISSUE-ERR trace=%s backend=%s lease=%s err=%v",
			r.cfg.trace, spec.Backend, spec.Lease, err)
		return baseEnv, nil
	}
	out := append([]string(nil), baseEnv...)
	out = append(out, credbroker.DispatchEnv(h.Token, d.cfg.BrokerURL, h.Lane, h.ID,
		h.ExpiresAt, h.MaxExpiresAt)...)
	if d.cfg.credDispatchLeaseMode() {
		d.logf("CRED-DISPATCH-LEASE trace=%s id=%s shared=%t derived_from=%s lane=%s backend=%s lease=%s expires=%s max_expires=%s",
			r.cfg.trace, h.ID, h.Shared, h.DerivedFrom, h.Lane, h.Backend, h.Lease,
			h.ExpiresAt.Format(time.RFC3339), h.MaxExpiresAt.Format(time.RFC3339))
		return out, h
	}
	d.logf("CRED-DISPATCH-ISSUE trace=%s id=%s lane=%s backend=%s lease=%s repo=%s entries=%d expires=%s max_expires=%s",
		r.cfg.trace, h.ID, h.Lane, h.Backend, h.Lease, h.Repo, len(h.Grants),
		h.ExpiresAt.Format(time.RFC3339), h.MaxExpiresAt.Format(time.RFC3339))
	return out, h
}

// discardDispatchHandle revokes a handle that was issued for an attempt that
// never became active (for example a failed env upload).
func (r *acpRunner) discardDispatchHandle(h *credbroker.DispatchHandle, reason string) {
	if h == nil {
		return
	}
	if err := h.Cancel(reason); err != nil {
		r.logf("CRED-DISPATCH-REVOKE-ERR trace=%s id=%s reason=%s err=%v", r.cfg.trace, h.ID, reason, err)
		return
	}
	r.logf("CRED-DISPATCH-REVOKE trace=%s id=%s reason=%s", r.cfg.trace, h.ID, reason)
}

func (d *credDispatchIssuer) replace(h *credbroker.DispatchHandle, logf func(string, ...any), trace string) {
	d.mu.Lock()
	old := d.active
	d.active = h
	d.mu.Unlock()
	if old != nil {
		if err := old.Cancel("superseded"); err != nil {
			logf("CRED-DISPATCH-REVOKE-ERR trace=%s id=%s reason=superseded err=%v", trace, old.ID, err)
		} else {
			logf("CRED-DISPATCH-REVOKE trace=%s id=%s reason=superseded", trace, old.ID)
		}
	}
}

// revokeDispatchCred revokes the active capability. Reasons are fixed strings
// chosen by acp-remote; they contain no token and no credential value.
func (r *acpRunner) revokeDispatchCred(reason string, cancelled bool) {
	d := r.credDispatch
	if d == nil {
		return
	}
	d.mu.Lock()
	h := d.active
	d.active = nil
	d.mu.Unlock()
	if h == nil {
		return
	}
	var err error
	if cancelled {
		err = h.Cancel(reason)
	} else {
		err = h.Settle(reason)
	}
	if err != nil {
		r.logf("CRED-DISPATCH-REVOKE-ERR trace=%s id=%s reason=%s err=%v", r.cfg.trace, h.ID, reason, err)
		return
	}
	r.logf("CRED-DISPATCH-REVOKE trace=%s id=%s reason=%s", r.cfg.trace, h.ID, reason)
}

// renewDispatchCred is the sliding-renewal hook for long sessions. It is not
// wired into a heartbeat yet; the handle API is exercised by tests and the
// store enforces the hard cap below 24h.
func (r *acpRunner) renewDispatchCred(ttl time.Duration) error {
	d := r.credDispatch
	if d == nil {
		return nil
	}
	d.mu.Lock()
	h := d.active
	d.mu.Unlock()
	if h == nil {
		return nil
	}
	_, err := h.Renew(ttl)
	if err != nil {
		r.logf("CRED-DISPATCH-RENEW-ERR trace=%s id=%s err=%v", r.cfg.trace, h.ID, err)
		return err
	}
	return nil
}
