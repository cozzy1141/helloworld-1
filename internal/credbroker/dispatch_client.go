package credbroker

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

// AdminClient is the acp-remote side of the dispatch-time issuance wiring. It
// talks to the broker's 0600 unix socket only; no capability is ever minted
// over TCP. The client is intentionally small: issue, renew, revoke.
type AdminClient struct {
	socket string
	hc     *http.Client
}

// NewAdminClient builds a client bound to one admin socket. An empty socket is
// rejected at call time so a default-off dispatch path never invents a default
// production endpoint.
func NewAdminClient(socket string) *AdminClient {
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", socket)
		},
		// The socket is local; proxy inheritance would be a routing surprise.
		Proxy: nil,
	}
	return &AdminClient{socket: socket, hc: &http.Client{Transport: tr, Timeout: 5 * time.Second}}
}

func (c *AdminClient) endpoint(path string) string {
	return "http://unix" + path
}

func (c *AdminClient) post(ctx context.Context, path string, in, out any) error {
	if c == nil || strings.TrimSpace(c.socket) == "" {
		return fmt.Errorf("cred-dispatch: admin socket is not configured")
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return fmt.Errorf("cred-dispatch: marshal request: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint(path), bytes.NewReader(raw))
	if err != nil {
		return fmt.Errorf("cred-dispatch: build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.hc.Do(req)
	if err != nil {
		return fmt.Errorf("cred-dispatch: admin socket: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		msg := strings.TrimSpace(Sanitize(string(body)))
		if len(msg) > 512 {
			msg = msg[:512]
		}
		return fmt.Errorf("cred-dispatch: admin status %d: %s", resp.StatusCode, msg)
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("cred-dispatch: decode admin response: %w", err)
	}
	return nil
}

// Issue mints one capability from the declaration. The returned handle owns
// the plaintext token and knows how to revoke or renew it.
func (c *AdminClient) Issue(ctx context.Context, spec DispatchSpec) (*DispatchHandle, error) {
	in, err := spec.Normalize()
	if err != nil {
		return nil, err
	}
	req := issueRequest{
		Kind: in.Kind, Trace: in.Trace, Session: in.Session, Lane: in.Lane,
		Backend: in.Backend, Lease: in.Lease, Repo: in.Repo,
		TTLSec: int(in.TTL / time.Second), MaxTTLS: int(in.MaxTTL / time.Second),
		Grants: in.Grants,
	}
	var resp issueResponse
	if err := c.post(ctx, "/v1/capability", req, &resp); err != nil {
		return nil, err
	}
	if strings.TrimSpace(resp.Token) == "" {
		return nil, fmt.Errorf("cred-dispatch: admin returned an empty capability")
	}
	h := &DispatchHandle{
		Token: resp.Token, ID: resp.ID, Trace: in.Trace, Lane: in.Lane,
		Backend: in.Backend, Lease: in.Lease, Repo: resp.Repo,
		Grants: respGrants(in.Grants), ExpiresAt: resp.ExpiresAt, MaxExpiresAt: resp.MaxExpiry,
	}
	h.revoke = func(reason string) error { return c.revoke(resp.Token, reason) }
	h.renew = func(ttl time.Duration) (Renewed, error) { return c.renew(ctx, resp.Token, ttl) }
	return h, nil
}

func respGrants(in []Grant) []Grant {
	out := make([]Grant, len(in))
	for i := range in {
		out[i] = in[i]
		out[i].Ops = append([]string(nil), in[i].Ops...)
		out[i].RefAllow = append([]string(nil), in[i].RefAllow...)
		out[i].RefDeny = append([]string(nil), in[i].RefDeny...)
		out[i].Models = append([]string(nil), in[i].Models...)
		out[i].Hosts = append([]string(nil), in[i].Hosts...)
	}
	return out
}

func (c *AdminClient) renew(ctx context.Context, token string, ttl time.Duration) (Renewed, error) {
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	var out struct {
		ID         string    `json:"id"`
		ExpiresAt  time.Time `json:"expires_at"`
		RenewCount int       `json:"renew_count"`
	}
	if err := c.post(ctx, "/v1/capability/renew", renewRequest{
		Token: token, TTLSec: int(ttl / time.Second),
	}, &out); err != nil {
		return Renewed{}, err
	}
	return Renewed{ID: out.ID, ExpiresAt: out.ExpiresAt, RenewCount: out.RenewCount}, nil
}

// Revoke is safe to call after a successful settle. A missing record means the
// token was already gone (expired/reaped), which is not an error for cleanup.
func (c *AdminClient) Revoke(token, reason string) error { return c.revoke(token, reason) }

func (c *AdminClient) revoke(token, reason string) error {
	if strings.TrimSpace(token) == "" {
		return nil
	}
	// Revocation must not depend on the session context: acp-remote can be
	// cancelled the moment this runs, and a cancelled context would leave a
	// live capability behind.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := c.post(ctx, "/v1/capability/revoke", revokeRequest{
		Token: token, Reason: reason,
	}, nil)
	if err != nil && strings.Contains(err.Error(), "admin status 404") {
		return nil
	}
	return err
}
