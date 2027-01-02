package dash

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/stickland1101/bridge/internal/actionsdispatch"
)

// GitHub Actions dispatch accounts (user order 2027-01-01): dash manages
// Actions accounts and dispatches sessions to them; Colab is the script
// runner. Tokens are cred vault refs only — resolution goes through the
// cred-broker 0600 admin socket (kind=github-actions whitelist), the value
// lives only in dispatcher memory for one dispatch and is never returned.

func (c *Collector) actionsEnabled() bool {
	return strings.TrimSpace(c.cfg.ActionsAccountsPath) != ""
}

func (c *Collector) actionsStore() *actionsdispatch.Store {
	return actionsdispatch.NewStore(c.cfg.ActionsAccountsPath)
}

// actionsResolveToken is the default TokenResolver: broker admin socket
// resolve, kind=github-actions + repo/ref policy enforced broker-side.
func (c *Collector) actionsResolveToken(ctx context.Context, ref, repo, branch string) (string, error) {
	if c.cfg.ActionsTokenResolver != nil {
		return c.cfg.ActionsTokenResolver(ctx, ref, repo, branch)
	}
	socket := c.credsBrokerSocket()
	if socket == "" {
		return "", fmt.Errorf("cred-broker socket not configured")
	}
	name := strings.TrimPrefix(ref, "cred://")
	client := newBrokerKeystoreClient(socket)
	status, raw, err := client.do(http.MethodPost, "/v1/keystore/resolve", map[string]any{
		"actor": "dash-actions", "name": name, "kind": "github-actions",
		"repo": repo, "ref": "refs/heads/" + branch,
	})
	if err != nil {
		return "", err
	}
	var out struct {
		OK     bool   `json:"ok"`
		Secret string `json:"secret"`
		Error  string `json:"error"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || status != http.StatusOK || !out.OK || out.Secret == "" {
		msg := out.Error
		if msg == "" {
			msg = fmt.Sprintf("broker resolve HTTP %d", status)
		}
		return "", fmt.Errorf("resolve %s: %s", ref, msg)
	}
	return out.Secret, nil
}

type actionsRequest struct {
	Op          string `json:"op"` // add|update|delete|toggle|dispatch-test|dispatch (legacy POST form)
	ID          string `json:"id"`
	Name        string `json:"name"`
	Owner       string `json:"owner"`
	Repo        string `json:"repo"`
	AgentBranch string `json:"agent_branch"`
	TokenRef    string `json:"token_ref"`
	Token       string `json:"token"` // add-token only; never stored/logged/echoed
	Concurrency *int   `json:"concurrency"`
	Enabled     *bool  `json:"enabled"`
	TaskID      string          `json:"task_id"`
	TaskBook    string          `json:"task_book"`
	Checkpoint  json.RawMessage `json:"checkpoint,omitempty"` // relay successor handover, optional
}

// dispatchRecord is the pollable state of one async dispatch-test.
// In-memory only: after a restart GET dispatches/{id} is 404 and the
// account card's last_run_id/last_run_url remain the durable handle.
type dispatchRecord struct {
	DispatchID string    `json:"dispatch_id"`
	AccountID  string    `json:"account_id"`
	TaskID     string    `json:"task_id"`
	Status     string    `json:"status"` // queued|running|done|blocked|unverified|failed
	RunID      int64     `json:"run_id,omitempty"`
	RunURL     string    `json:"run_url,omitempty"`
	Verdict    string    `json:"verdict,omitempty"`
	Relay      string    `json:"relay,omitempty"` // relay decision action, empty = no relay
	Error      string    `json:"error,omitempty"`
	CreatedAt  time.Time `json:"created_at"`
	UpdatedAt  time.Time `json:"updated_at"`
}

// dispatchRecordStore is the single-writer in-memory dispatch state
// store; handlers and the dispatch goroutine only touch it via these
// methods, so record mutation stays under one lock.
type dispatchRecordStore struct {
	mu sync.Mutex
	m  map[string]*dispatchRecord
}

func newDispatchRecordStore() *dispatchRecordStore {
	return &dispatchRecordStore{m: map[string]*dispatchRecord{}}
}

func (s *dispatchRecordStore) put(rec *dispatchRecord) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[rec.DispatchID] = rec
}

func (s *dispatchRecordStore) get(id string) (dispatchRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec, ok := s.m[id]
	if !ok {
		return dispatchRecord{}, false
	}
	return *rec, true
}

func (s *dispatchRecordStore) update(id string, fn func(*dispatchRecord)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if rec, ok := s.m[id]; ok {
		fn(rec)
		rec.UpdatedAt = time.Now().UTC()
	}
}

var actionsDispatches = newDispatchRecordStore()

// actionsAddChecks echoes add-time probes. Remote branch/workflow/ref
// checks need token resolution (broker resolve is dispatch-scoped), so
// they are reported UNKNOWN, never faked as pass; only local format
// checks are real. A failed remote probe therefore cannot 422 here yet.
func actionsAddChecks(req actionsRequest) []map[string]any {
	return []map[string]any{
		{"name": "token_ref_format", "ok": strings.HasPrefix(req.TokenRef, "cred://"), "status": "ok"},
		{"name": "branch_remote", "ok": false, "status": "UNKNOWN", "detail": "needs token resolution; verified on first dispatch"},
		{"name": "workflow_remote", "ok": false, "status": "UNKNOWN", "detail": "needs token resolution; verified on first dispatch"},
		{"name": "ref_usable", "ok": false, "status": "UNKNOWN", "detail": "broker resolve is dispatch-scoped; verified on first dispatch"},
	}
}

// handleActions routes the UI REST contract plus the legacy POST op= form:
//
//	GET    api/actions/accounts                     list
//	POST   api/actions/accounts                     add (no op) | legacy op=add|update|toggle|delete|dispatch-test|dispatch
//	PATCH  api/actions/accounts/{id}                update/toggle
//	DELETE api/actions/accounts/{id}                delete
//	POST   api/actions/accounts/{id}/dispatch-test  async, returns dispatch_id immediately
//	GET    api/actions/dispatches/{id}              poll dispatch state
func (c *Collector) handleActions(w http.ResponseWriter, r *http.Request) {
	if !c.actionsEnabled() {
		writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "actions accounts disabled"})
		return
	}
	p := r.URL.Path
	i := strings.Index(p, "/api/actions/")
	rest := strings.Trim(p[i+len("/api/actions/"):], "/")
	parts := strings.Split(rest, "/")
	store := c.actionsStore()
	switch {
	case rest == "accounts" && r.Method == http.MethodGet:
		if !c.requireAdminRole(w, r, "actions.list", "") {
			return
		}
		list, err := store.List()
		if err != nil {
			writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, map[string]any{"ok": true, "enabled": true, "accounts": list})
	case rest == "accounts" && r.Method == http.MethodPost:
		c.handleActionsPost(w, r, store)
	case len(parts) == 2 && parts[0] == "accounts" && r.Method == http.MethodPatch:
		if !c.requireAdmin(w, r, "actions.update", "") {
			return
		}
		var req actionsRequest
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
			writeJSONStatus(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "bad json"})
			return
		}
		acct, err := store.Update(parts[1], patchFromRequest(req))
		if err != nil {
			c.audit(r, "actions.update", parts[1], false, err.Error())
			writeJSONStatus(w, statusForActionsErr(err), map[string]any{"ok": false, "error": err.Error()})
			return
		}
		c.audit(r, "actions.update", acct.ID, true, acct.RepoFull())
		writeActionsAccounts(w, store, acct, nil)
	case len(parts) == 2 && parts[0] == "accounts" && r.Method == http.MethodDelete:
		if !c.requireAdmin(w, r, "actions.delete", "") {
			return
		}
		if err := store.Delete(parts[1]); err != nil {
			c.audit(r, "actions.delete", parts[1], false, err.Error())
			writeJSONStatus(w, statusForActionsErr(err), map[string]any{"ok": false, "error": err.Error()})
			return
		}
		c.audit(r, "actions.delete", parts[1], true, "deleted")
		writeActionsAccounts(w, store, nil, nil)
	case len(parts) == 3 && parts[0] == "accounts" && parts[2] == "dispatch-test" && r.Method == http.MethodPost:
		c.handleActionsDispatchTest(w, r, store, parts[1])
	case len(parts) == 2 && parts[0] == "dispatches" && r.Method == http.MethodGet:
		if !c.requireAdminRole(w, r, "actions.dispatch.get", "") {
			return
		}
		rec, ok := actionsDispatches.get(parts[1])
		if !ok {
			writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "dispatch not found"})
			return
		}
		writeJSON(w, map[string]any{"ok": true, "dispatch_id": rec.DispatchID, "account_id": rec.AccountID,
			"task_id": rec.TaskID, "status": rec.Status, "run_id": rec.RunID, "run_url": rec.RunURL,
			"verdict": rec.Verdict, "relay": rec.Relay, "error": rec.Error, "created_at": rec.CreatedAt, "updated_at": rec.UpdatedAt})
	default:
		writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "unknown actions route"})
	}
}

func patchFromRequest(req actionsRequest) actionsdispatch.Patch {
	patch := actionsdispatch.Patch{Concurrency: req.Concurrency, Enabled: req.Enabled}
	if req.Name != "" {
		patch.Name = &req.Name
	}
	if req.AgentBranch != "" {
		patch.AgentBranch = &req.AgentBranch
	}
	if req.TokenRef != "" {
		patch.TokenRef = &req.TokenRef
	}
	return patch
}

// handleActionsDispatchTest starts the canary dispatch async and returns
// dispatch_id immediately; the UI polls GET api/actions/dispatches/{id}.
func (c *Collector) handleActionsDispatchTest(w http.ResponseWriter, r *http.Request, store *actionsdispatch.Store, accountID string) {
	if !c.requireAdmin(w, r, "actions.dispatch-test", "") {
		return
	}
	list, err := store.List()
	if err != nil {
		writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	found := false
	for _, a := range list {
		if a.ID == accountID {
			found = true
		}
	}
	if !found {
		writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "account not found"})
		return
	}
	taskID := "actions-canary"
	taskBook := "# actions canary\nReply with envelope verdict=done.\n"
	dispatchID := actionsdispatch.NewDispatchID(taskID)
	now := time.Now().UTC()
	actionsDispatches.put(&dispatchRecord{DispatchID: dispatchID, AccountID: accountID, TaskID: taskID,
		Status: "queued", CreatedAt: now, UpdatedAt: now})
	c.audit(r, "actions.dispatch-test", accountID, true, dispatchID)
	d := &actionsdispatch.Dispatcher{Store: store, ResolveToken: c.actionsResolveToken,
		GitHubBase: c.cfg.ActionsGitHubBaseURL}
	go func() {
		actionsDispatches.update(dispatchID, func(rec *dispatchRecord) { rec.Status = "running" })
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
		defer cancel()
		res, err := d.DispatchTo(ctx, accountID, dispatchID, taskID, taskBook)
		actionsDispatches.update(dispatchID, func(rec *dispatchRecord) {
			rec.RunID, rec.RunURL, rec.Verdict = res.RunID, res.RunURL, res.Verdict
			if res.Relay != nil {
				rec.Relay = res.Relay.Action
			}
			if err != nil {
				rec.Status = "failed"
				rec.Error = err.Error()
			} else {
				rec.Status = res.Verdict
				rec.Error = res.Detail
			}
		})
		// Dispatch terminal state lands as a durable evidence row (the
		// in-memory dispatchRecord alone is lost on restart).
		status := res.Verdict
		if err != nil {
			status = "failed"
		}
		c.recordEvidence("actions-dispatch:"+dispatchID, "actions_dispatch_terminal",
			fmt.Sprintf("status=%s verdict=%s run_id=%d account=%s", status, res.Verdict, res.RunID, accountID), nil)
	}()
	writeJSONStatus(w, http.StatusAccepted, map[string]any{"ok": true, "dispatch_id": dispatchID,
		"account_id": accountID, "status": "queued"})
}

// handleActionsPost is the legacy POST op= form; op omitted means add
// (the UI add form posts the account fields directly).
func (c *Collector) handleActionsPost(w http.ResponseWriter, r *http.Request, store *actionsdispatch.Store) {
	if !c.requireAdmin(w, r, "actions.write", "") {
		return
	}
	var req actionsRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "bad json"})
		return
	}
	if req.Op == "" {
		req.Op = "add"
	}
	action := "actions." + req.Op
	fail := func(status int, err error) {
		c.audit(r, action, req.ID, false, err.Error())
		writeJSONStatus(w, status, map[string]any{"ok": false, "error": err.Error()})
	}
	switch req.Op {
	case "add-token":
		c.handleAddToken(w, r, store, req)
	case "add":
		conc := 0
		if req.Concurrency != nil {
			conc = *req.Concurrency
		}
		enabled := true
		if req.Enabled != nil {
			enabled = *req.Enabled
		}
		acct, err := store.Add(actionsdispatch.Account{
			Name: req.Name, Owner: req.Owner, Repo: req.Repo, AgentBranch: req.AgentBranch,
			TokenRef: req.TokenRef, Concurrency: conc, Enabled: enabled,
		})
		if err != nil {
			fail(statusForActionsErr(err), err)
			return
		}
		c.audit(r, action, acct.ID, true, acct.RepoFull())
		writeActionsAccounts(w, store, acct, map[string]any{"checks": actionsAddChecks(req)})
	case "update", "toggle":
		acct, err := store.Update(req.ID, patchFromRequest(req))
		if err != nil {
			fail(statusForActionsErr(err), err)
			return
		}
		c.audit(r, action, acct.ID, true, acct.RepoFull())
		writeActionsAccounts(w, store, acct, nil)
	case "delete":
		if err := store.Delete(req.ID); err != nil {
			fail(statusForActionsErr(err), err)
			return
		}
		c.audit(r, action, req.ID, true, "deleted")
		writeActionsAccounts(w, store, nil, nil)
	case "dispatch-test", "dispatch":
		taskID := req.TaskID
		taskBook := req.TaskBook
		if req.Op == "dispatch-test" {
			if taskID == "" {
				taskID = "actions-canary"
			}
			if taskBook == "" {
				taskBook = "# actions canary\nReply with envelope verdict=done.\n"
			}
		}
		if taskID == "" || taskBook == "" {
			fail(http.StatusBadRequest, fmt.Errorf("task_id and task_book required"))
			return
		}
		d := &actionsdispatch.Dispatcher{
			Store: store, ResolveToken: c.actionsResolveToken,
			GitHubBase: c.cfg.ActionsGitHubBaseURL,
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Minute)
		defer cancel()
		var res actionsdispatch.Result
		var err error
		if len(req.Checkpoint) > 0 {
			// relay successor: checkpoint 校验失败 fail-closed, 不派空白 successor
			var cp actionsdispatch.Checkpoint
			cp, err = actionsdispatch.ParseCheckpoint(req.Checkpoint)
			if err == nil {
				res, err = d.DispatchSuccessor(ctx, taskID, taskBook, cp)
			}
		} else {
			res, err = d.Dispatch(ctx, taskID, taskBook)
		}
		if err != nil {
			c.audit(r, action, taskID, false, err.Error())
			writeJSONStatus(w, statusForActionsErr(err), map[string]any{"ok": false, "error": err.Error(), "result": res})
			return
		}
		c.audit(r, action, taskID, res.Verdict == "done", res.Verdict)
		list, _ := store.List()
		writeJSON(w, map[string]any{"ok": true, "result": res, "accounts": list})
	default:
		fail(http.StatusBadRequest, fmt.Errorf("unknown op %q", req.Op))
	}
}

func statusForActionsErr(err error) int {
	switch {
	case errors.Is(err, actionsdispatch.ErrDuplicate):
		return http.StatusConflict
	case errors.Is(err, actionsdispatch.ErrNotFound):
		return http.StatusNotFound
	case errors.Is(err, actionsdispatch.ErrValidation):
		return http.StatusBadRequest
	case errors.Is(err, actionsdispatch.ErrNoAccount):
		return http.StatusServiceUnavailable
	default:
		return http.StatusBadGateway
	}
}

func writeActionsAccounts(w http.ResponseWriter, store *actionsdispatch.Store, acct any, extra map[string]any) {
	list, _ := store.List()
	out := map[string]any{"ok": true, "accounts": list}
	if acct != nil {
		out["account"] = acct
	}
	for k, v := range extra {
		out[k] = v
	}
	writeJSON(w, out)
}
