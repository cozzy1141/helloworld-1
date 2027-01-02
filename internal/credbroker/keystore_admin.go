package credbroker

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"
)

// Admin-socket keystore management (0600 unix socket only): list metadata,
// import/update/rotate a value into ciphertext, delete an entry, and —
// decision A (2027-01-01) — resolve only kind=github-actions entries inside
// their repo/ref policy for the dash Actions dispatcher, audited per use.
// No other kind is resolvable on any socket.

type keystorePutRequest struct {
	Actor           string   `json:"actor"`
	Replace         bool     `json:"replace"`
	Name            string   `json:"name"`
	Kind            string   `json:"kind"`
	Username        string   `json:"username"`
	Upstream        string   `json:"upstream"`
	Secret          string   `json:"secret"`
	Ops             []string `json:"ops"`
	Repos           []string `json:"repos"`
	Refs            []string `json:"refs"`
	Hosts           []string `json:"hosts"`
	Models          []string `json:"models"`
	Consumers       []string `json:"consumers"`
	ExpiresAt       string   `json:"expires_at"`
	RotateAfterDays int      `json:"rotate_after_days"`
}

type keystoreRotateRequest struct {
	Actor  string `json:"actor"`
	Name   string `json:"name"`
	Secret string `json:"secret"`
}

type keystoreDeleteRequest struct {
	Actor string `json:"actor"`
	Name  string `json:"name"`
}

func writeKeystoreJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) handleKeystoreList(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeKeystoreJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	entries := []KeyEntry{}
	if s.Keys != nil {
		entries = s.Keys.List()
	}
	writeKeystoreJSON(w, http.StatusOK, map[string]any{"ok": true, "entries": entries})
}

func (s *Server) handleKeystorePut(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeKeystoreJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	if s.Keys == nil {
		writeKeystoreJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "keystore unavailable"})
		return
	}
	var req keystorePutRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeKeystoreJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "bad json"})
		return
	}
	in := KeyInput{
		Name: req.Name, Kind: req.Kind, Username: req.Username, Upstream: req.Upstream,
		Secret: req.Secret,
		Policy: KeyPolicy{Ops: req.Ops, Repos: req.Repos, Refs: req.Refs,
			Hosts: req.Hosts, Models: req.Models, Consumers: req.Consumers},
		RotateAfterDays: req.RotateAfterDays,
	}
	if req.ExpiresAt != "" {
		t, err := time.Parse(time.RFC3339, req.ExpiresAt)
		if err != nil {
			writeKeystoreJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "expires_at must be RFC3339"})
			return
		}
		in.ExpiresAt = t
	}
	req.Secret = ""
	entry, err := s.Keys.Put(req.Actor, in, req.Replace)
	if err != nil {
		writeKeystoreJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": keystoreErrMessage(err)})
		return
	}
	if err := s.Keys.Verify(entry.Name); err != nil {
		writeKeystoreJSON(w, http.StatusInternalServerError, map[string]any{
			"ok": false, "error": "条目写入后不可解密，已保留现场"})
		return
	}
	writeKeystoreJSON(w, http.StatusOK, map[string]any{"ok": true, "entry": entry})
}

func (s *Server) handleKeystoreRotate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeKeystoreJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	if s.Keys == nil {
		writeKeystoreJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "keystore unavailable"})
		return
	}
	var req keystoreRotateRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeKeystoreJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "bad json"})
		return
	}
	secret := req.Secret
	req.Secret = ""
	entry, err := s.Keys.Rotate(req.Actor, req.Name, secret)
	if err != nil {
		writeKeystoreJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": keystoreErrMessage(err)})
		return
	}
	if err := s.Keys.Verify(entry.Name); err != nil {
		writeKeystoreJSON(w, http.StatusInternalServerError, map[string]any{
			"ok": false, "error": "条目轮换后不可解密，已保留现场"})
		return
	}
	writeKeystoreJSON(w, http.StatusOK, map[string]any{"ok": true, "entry": entry})
}

func (s *Server) handleKeystoreDelete(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeKeystoreJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	if s.Keys == nil {
		writeKeystoreJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "keystore unavailable"})
		return
	}
	var req keystoreDeleteRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeKeystoreJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "bad json"})
		return
	}
	if err := s.Keys.Delete(req.Actor, req.Name); err != nil {
		writeKeystoreJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": keystoreErrMessage(err)})
		return
	}
	writeKeystoreJSON(w, http.StatusOK, map[string]any{"ok": true, "name": req.Name})
}

func keystoreErrMessage(err error) string {
	if errors.Is(err, ErrKeyNotFound) || errors.Is(err, ErrKeyExists) || errors.Is(err, ErrKeyLocked) {
		return err.Error()
	}
	return fmt.Sprintf("%v", err)
}

// keystoreResolveRequest is the decision-A resolve contract: only
// kind=github-actions entries, only for a repo/ref inside the entry policy.
type keystoreResolveRequest struct {
	Actor    string `json:"actor"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
	Repo     string `json:"repo"`
	Ref      string `json:"ref"`
	Consumer string `json:"consumer"`
	Host     string `json:"host"`
}

// handleKeystoreResolve returns one github-actions token to the dash
// dispatcher over the 0600 admin socket. The value exists only in this
// response and the dispatcher's memory for one dispatch; it is never
// logged, and every allow/deny is audited (ResolveEntrySecret writes the
// key.use row and fails closed if it cannot).
func (s *Server) handleKeystoreResolve(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeKeystoreJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	if s.Keys == nil {
		writeKeystoreJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "error": "keystore unavailable"})
		return
	}
	var req keystoreResolveRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeKeystoreJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "bad json"})
		return
	}
	deny := func(status int, code string) {
		_ = s.Keys.auditKey(Event{Actor: req.Actor, Event: "key.resolve", Entry: req.Name,
			Kind: req.Kind, Decision: "deny", Result: "denied", Code: code, Repo: req.Repo, Ref: req.Ref})
		writeKeystoreJSON(w, status, map[string]any{"ok": false, "error": code})
	}
	if req.Kind != KeyKindGitHubActions && req.Kind != KeyKindLoginSession {
		deny(http.StatusForbidden, "resolve-kind-not-allowed")
		return
	}
	entry, err := s.Keys.Get(req.Name)
	if err != nil {
		deny(http.StatusNotFound, "entry-not-found")
		return
	}
	if entry.Kind != req.Kind {
		deny(http.StatusForbidden, "entry-kind-mismatch")
		return
	}
	if req.Kind == KeyKindLoginSession {
		// Cookie sessions resolve only to the policy-named consumer daemon,
		// for a cookie domain inside the entry policy. Actor must be the
		// consumer itself; dash can store but never read back.
		if req.Actor != req.Consumer || !containsOp(entry.Policy.Consumers, req.Consumer) {
			deny(http.StatusForbidden, "consumer-not-allowed")
			return
		}
		if !containsOp(entry.Policy.Ops, OpInject) || !containsOp(entry.Policy.Hosts, req.Host) {
			deny(http.StatusForbidden, "host-outside-policy")
			return
		}
		secret, err := s.Keys.ResolveEntrySecret(req.Name)
		if err != nil {
			writeKeystoreJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": keystoreErrMessage(err)})
			return
		}
		writeKeystoreJSON(w, http.StatusOK, map[string]any{"ok": true, "name": req.Name, "secret": secret})
		return
	}
	if !containsOp(entry.Policy.Ops, OpDispatch) {
		deny(http.StatusForbidden, "dispatch-op-not-allowed")
		return
	}
	repoOK := false
	for _, p := range entry.Policy.Repos {
		if p == req.Repo || globMatch(p, req.Repo) {
			repoOK = true
		}
	}
	refOK := false
	for _, p := range entry.Policy.Refs {
		if matchRef(p, req.Ref) {
			refOK = true
		}
	}
	if !repoOK || !refOK {
		deny(http.StatusForbidden, "repo-or-ref-outside-policy")
		return
	}
	secret, err := s.Keys.ResolveEntrySecret(req.Name)
	if err != nil {
		writeKeystoreJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": keystoreErrMessage(err)})
		return
	}
	writeKeystoreJSON(w, http.StatusOK, map[string]any{"ok": true, "name": req.Name, "secret": secret})
}
