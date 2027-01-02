package dash

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/stickland1101/bridge/internal/credbroker"
	"github.com/stickland1101/bridge/internal/loginflow"
)

// LoginFlow dash embed (user order 2027-01-02): one paste box + 登录并添加.
// Cookie goes paste -> validate -> broker vault ciphertext (kind=login-session,
// policy consumers=[account-node-daemon]) -> daemon receives only cred_ref ->
// canary. Dash never stores, logs, or echoes the cookie; the registry file
// holds sanitized metadata + ref only.

type loginFlowAccount struct {
	ID           string    `json:"id"`
	Provider     string    `json:"provider"`
	Email        string    `json:"email,omitempty"`
	AuthState    string    `json:"auth_state"`
	QuotaPercent *int      `json:"quota_percent,omitempty"`
	QuotaText    string    `json:"quota_text,omitempty"`
	CredRef      string    `json:"cred_ref"`
	Canary       string    `json:"canary"`
	UpdatedAt    time.Time `json:"updated_at"`
}

var loginFlowMu sync.Mutex

func (c *Collector) loginFlowEnabled() bool {
	return strings.TrimSpace(c.cfg.LoginFlowAccountsPath) != ""
}

func (c *Collector) loginFlowLoad() ([]loginFlowAccount, error) {
	raw, err := os.ReadFile(c.cfg.LoginFlowAccountsPath)
	if errors.Is(err, os.ErrNotExist) {
		return []loginFlowAccount{}, nil
	}
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(string(raw)) == "" {
		return []loginFlowAccount{}, nil
	}
	var list []loginFlowAccount
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, err
	}
	if list == nil {
		list = []loginFlowAccount{}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
	return list, nil
}

func (c *Collector) loginFlowSave(list []loginFlowAccount) error {
	if err := os.MkdirAll(filepath.Dir(c.cfg.LoginFlowAccountsPath), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	tmp := c.cfg.LoginFlowAccountsPath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, c.cfg.LoginFlowAccountsPath)
}

// vault store: broker admin socket put, kind=login-session. Replace=true so
// re-pasting a rotated cookie for the same account overwrites in place.
type loginFlowVault struct{ c *Collector }

func (v loginFlowVault) Put(ctx context.Context, name, username, secret string, hosts []string) (string, error) {
	if v.c.cfg.LoginFlowVaultPut != nil {
		return v.c.cfg.LoginFlowVaultPut(ctx, name, username, secret, hosts)
	}
	socket := v.c.credsBrokerSocket()
	if socket == "" {
		return "", fmt.Errorf("cred-broker socket not configured")
	}
	client := newBrokerKeystoreClient(socket)
	status, resp, err := client.post("/v1/keystore/put", map[string]any{
		"actor": "dash-loginflow", "replace": true, "name": name,
		"kind": credbroker.KeyKindLoginSession, "username": username,
		"upstream": "https://muse.ai", "secret": secret,
		"ops": []string{credbroker.OpInject}, "hosts": hosts,
		"consumers": []string{"account-node-daemon"},
	})
	if err != nil {
		return "", err
	}
	if status != http.StatusOK || resp == nil || !resp.OK {
		msg := "vault put failed"
		if resp != nil && resp.Error != "" {
			msg = resp.Error
		}
		return "", fmt.Errorf("%s (HTTP %d)", msg, status)
	}
	return "cred://" + name, nil
}

func (c *Collector) loginFlowVaultDelete(ctx context.Context, name string) error {
	if c.cfg.LoginFlowVaultDelete != nil {
		return c.cfg.LoginFlowVaultDelete(ctx, name)
	}
	socket := c.credsBrokerSocket()
	if socket == "" {
		return fmt.Errorf("cred-broker socket not configured")
	}
	client := newBrokerKeystoreClient(socket)
	status, resp, err := client.post("/v1/keystore/delete", map[string]any{
		"actor": "dash-loginflow", "name": name,
	})
	if err != nil {
		return err
	}
	if status != http.StatusOK || resp == nil || !resp.OK {
		return fmt.Errorf("vault delete HTTP %d", status)
	}
	return nil
}

// daemon injector + canary over loopback HTTP with Bearer token from env.
// The daemon receives {uuid, alias, provider, cred_ref} — never a cookie.
type loginFlowDaemon struct{ c *Collector }

func (d loginFlowDaemon) call(ctx context.Context, method, path string, body any) (int, []byte, error) {
	base := strings.TrimSuffix(strings.TrimSpace(d.c.cfg.LoginFlowDaemonURL), "/")
	if base == "" {
		base = "http://127.0.0.1:19733"
	}
	var rdr io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		rdr = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, base+path, rdr)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if tok := strings.TrimSpace(d.c.cfg.LoginFlowDaemonToken); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, raw, err
}

func (d loginFlowDaemon) Inject(ctx context.Context, ref loginflow.AccountRef) error {
	status, raw, err := d.call(ctx, http.MethodPost, "/accounts", map[string]any{
		"uuid": ref.ID, "alias": ref.Email, "provider": ref.Provider, "cred_ref": ref.CredRef,
	})
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("daemon inject HTTP %d: %s", status, daemonErr(raw))
	}
	return nil
}

func (d loginFlowDaemon) Check(ctx context.Context, id string) (loginflow.Identity, error) {
	status, raw, err := d.call(ctx, http.MethodPost, "/canary", map[string]any{"account_uuid": id})
	if err != nil {
		return loginflow.Identity{}, err
	}
	var out struct {
		OK           bool   `json:"ok"`
		AuthState    string `json:"auth_state"`
		QuotaPercent *int   `json:"quota_percent"`
		QuotaText    string `json:"quota_text"`
		Error        string `json:"error"`
	}
	_ = json.Unmarshal(raw, &out)
	if status != http.StatusOK || !out.OK {
		msg := out.Error
		if msg == "" {
			msg = fmt.Sprintf("HTTP %d", status)
		}
		return loginflow.Identity{}, fmt.Errorf("%s", msg)
	}
	return loginflow.Identity{AuthState: out.AuthState, QuotaPercent: out.QuotaPercent, QuotaText: out.QuotaText}, nil
}

func daemonErr(raw []byte) string {
	var out struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(raw, &out) == nil && out.Error != "" {
		return out.Error
	}
	return "unknown"
}

func (c *Collector) handleLoginFlow(w http.ResponseWriter, r *http.Request) {
	if !c.loginFlowEnabled() {
		writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "loginflow disabled"})
		return
	}
	p := r.URL.Path
	i := strings.Index(p, "/api/loginflow/")
	rest := strings.Trim(p[i+len("/api/loginflow/"):], "/")
	parts := strings.Split(rest, "/")
	switch {
	case rest == "accounts" && r.Method == http.MethodGet:
		if !c.requireAdminRole(w, r, "loginflow.list", "") {
			return
		}
		loginFlowMu.Lock()
		list, err := c.loginFlowLoad()
		loginFlowMu.Unlock()
		if err != nil {
			writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, map[string]any{"ok": true, "enabled": true, "accounts": list,
			"attempt": (&loginflow.MuseAdapter{}).StartAttempt(), "bookmarklet": loginflow.Bookmarklet()})
	case rest == "accounts" && r.Method == http.MethodPost:
		c.handleLoginFlowAdd(w, r)
	case len(parts) == 2 && parts[0] == "accounts" && r.Method == http.MethodDelete:
		c.handleLoginFlowDelete(w, r, parts[1])
	default:
		writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "unknown loginflow route"})
	}
}

func (c *Collector) handleLoginFlowAdd(w http.ResponseWriter, r *http.Request) {
	if !c.requireAdmin(w, r, "loginflow.add", "") {
		return
	}
	var req struct {
		Provider string `json:"provider"`
		Channel  string `json:"channel"`
		Paste    string `json:"paste"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&req); err != nil {
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"ok": false, "step": "format", "error": "bad json"})
		return
	}
	if req.Provider == "" {
		req.Provider = "muse"
	}
	if req.Provider != "muse" {
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"ok": false, "step": "format", "error": "unknown provider " + req.Provider})
		return
	}
	daemon := loginFlowDaemon{c: c}
	flow := loginflow.Flow{
		Adapter:  &loginflow.MuseAdapter{Origin: c.cfg.LoginFlowMuseOrigin},
		Store:    loginFlowVault{c: c},
		Injector: daemon,
		Canary:   daemon,
	}
	res, err := flow.Run(r.Context(), req.Paste, req.Channel)
	req.Paste = ""
	if err != nil {
		var se *loginflow.StepError
		step := "validate"
		if errors.As(err, &se) {
			step = se.Step
		}
		c.audit(r, "loginflow.add", req.Provider, false, step)
		status := loginFlowStepStatus(step)
		out := map[string]any{"ok": false, "step": step, "error": err.Error()}
		if res.ID != "" { // stored+injected but canary failed: keep the row visible
			out["account"] = c.loginFlowUpsert(res)
			loginFlowMu.Lock()
			list, _ := c.loginFlowLoad()
			loginFlowMu.Unlock()
			out["accounts"] = list
		}
		writeJSONStatus(w, status, out)
		return
	}
	acct := c.loginFlowUpsert(res)
	c.audit(r, "loginflow.add", acct.ID, true, "loginflow_account_added cookie_vault_stored loginflow_canary_ok "+acct.Email)
	loginFlowMu.Lock()
	list, _ := c.loginFlowLoad()
	loginFlowMu.Unlock()
	writeJSON(w, map[string]any{"ok": true, "account": acct, "accounts": list})
}

func (c *Collector) loginFlowUpsert(res loginflow.Result) loginFlowAccount {
	acct := loginFlowAccount{ID: res.ID, Provider: res.Provider, Email: res.Email,
		AuthState: res.AuthState, QuotaPercent: res.QuotaPercent, QuotaText: res.QuotaText,
		CredRef: res.CredRef, Canary: res.Canary, UpdatedAt: time.Now().UTC()}
	loginFlowMu.Lock()
	defer loginFlowMu.Unlock()
	list, _ := c.loginFlowLoad()
	found := false
	for i := range list {
		if list[i].ID == acct.ID {
			list[i] = acct
			found = true
		}
	}
	if !found {
		list = append(list, acct)
	}
	_ = c.loginFlowSave(list)
	return acct
}

func (c *Collector) handleLoginFlowDelete(w http.ResponseWriter, r *http.Request, id string) {
	if !c.requireAdmin(w, r, "loginflow.delete", id) {
		return
	}
	loginFlowMu.Lock()
	list, err := c.loginFlowLoad()
	loginFlowMu.Unlock()
	if err != nil {
		writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	var target *loginFlowAccount
	kept := []loginFlowAccount{}
	for i := range list {
		if list[i].ID == id {
			target = &list[i]
		} else {
			kept = append(kept, list[i])
		}
	}
	if target == nil {
		writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "account not found"})
		return
	}
	// Lifecycle removal: daemon row first, then vault entry, then registry.
	// Any unconfirmed step stops before the registry forgets the ref, so a
	// daemon outage cannot silently orphan the daemon-side account or
	// destroy the vault entry while the row still points at it.
	daemon := loginFlowDaemon{c: c}
	status, _, err := daemon.call(r.Context(), http.MethodDelete, "/accounts/"+id, nil)
	if err != nil {
		c.audit(r, "loginflow.delete", id, false, "daemon")
		writeJSONStatus(w, http.StatusBadGateway, map[string]any{"ok": false, "step": "inject", "error": "daemon delete unconfirmed: " + err.Error()})
		return
	}
	if status >= 300 && status != http.StatusNotFound {
		c.audit(r, "loginflow.delete", id, false, "daemon")
		writeJSONStatus(w, http.StatusBadGateway, map[string]any{"ok": false, "step": "inject", "error": fmt.Sprintf("daemon delete HTTP %d", status)})
		return
	}
	if err := c.loginFlowVaultDelete(r.Context(), strings.TrimPrefix(target.CredRef, "cred://")); err != nil {
		c.audit(r, "loginflow.delete", id, false, "vault")
		writeJSONStatus(w, http.StatusBadGateway, map[string]any{"ok": false, "step": "store", "error": err.Error()})
		return
	}
	loginFlowMu.Lock()
	err = c.loginFlowSave(kept)
	loginFlowMu.Unlock()
	if err != nil {
		writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	c.audit(r, "loginflow.delete", id, true, "deleted")
	writeJSON(w, map[string]any{"ok": true, "accounts": kept})
}

// loginFlowStepStatus maps flow steps to HTTP status: caller-fixable capture
// problems are 400, downstream vault/daemon/canary failures are 502.
func loginFlowStepStatus(step string) int {
	switch step {
	case "store", "inject", "canary":
		return http.StatusBadGateway
	default:
		return http.StatusBadRequest
	}
}
