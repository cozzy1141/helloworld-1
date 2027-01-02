// Package actionsdispatch manages GitHub Actions dispatch accounts for the
// bridge dash: account CRUD (token only as a cred vault ref, never a value),
// account selection (concurrency 0 = unlimited, only measured failures
// circuit-break), and the dispatch chain push task file -> poll workflow
// run -> recover envelope artifact. Session dispatch defaults to Actions;
// Colab is the script runner.
package actionsdispatch

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/stickland1101/bridge/internal/fsutil"
)

var (
	ErrDuplicate  = errors.New("actionsdispatch: duplicate account (owner,repo,branch)")
	ErrNotFound   = errors.New("actionsdispatch: account not found")
	ErrNoAccount  = errors.New("actionsdispatch: no available actions account")
	ErrValidation = errors.New("actionsdispatch: invalid account")
)

// Account is one GitHub Actions dispatch endpoint. TokenRef is a cred vault
// reference (cred://<entry>); the token value never enters this package's
// stored state, logs, or API responses.
type Account struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	Owner       string     `json:"owner"`
	Repo        string     `json:"repo"`
	AgentBranch string     `json:"agent_branch"`
	TokenRef    string     `json:"token_ref"`
	Concurrency int        `json:"concurrency"` // 0 = unlimited
	Enabled     bool       `json:"enabled"`
	Health      string     `json:"health"` // ok/degraded/down/UNKNOWN
	Inflight    int        `json:"inflight"`
	LastRunID   *int64     `json:"last_run_id"`
	LastRunURL  *string    `json:"last_run_url"`
	LastVerdict *string    `json:"last_verdict"`
	LastFailAt  *time.Time `json:"last_fail_at,omitempty"`
	// Executor memory surface from the last recovered envelope; pointers
	// stay nil (UNKNOWN on the dash) until a real sample lands.
	LastRunnerMemTotalMB   *int64 `json:"last_runner_mem_total_mb,omitempty"`
	LastRunnerMemAvailMB   *int64 `json:"last_runner_mem_avail_mb,omitempty"`
	LastRunnerCPUCores     *int   `json:"last_runner_cpu_cores,omitempty"`
	LastSessionRSSPeakMB   *int64 `json:"last_session_rss_peak_mb,omitempty"`
	RunnerSamples          int    `json:"runner_samples,omitempty"`
	LastParallelLimit      *int   `json:"last_parallel_limit,omitempty"`
	LastParallelLimitState string `json:"last_parallel_limit_state,omitempty"` // ok|UNKNOWN
	LastRelayAction        string `json:"last_relay_action,omitempty"`
	LastRelayReason        string `json:"last_relay_reason,omitempty"`
	LastRelayAttempt       int    `json:"last_relay_attempt,omitempty"`
	CreatedAt              time.Time `json:"created_at"`
	UpdatedAt              time.Time `json:"updated_at"`
}

func (a Account) RepoFull() string { return a.Owner + "/" + a.Repo }

var namePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)

func validate(a Account) error {
	if !namePattern.MatchString(a.Name) || !namePattern.MatchString(a.Owner) || !namePattern.MatchString(a.Repo) {
		return fmt.Errorf("%w: name/owner/repo format", ErrValidation)
	}
	if strings.TrimSpace(a.AgentBranch) == "" || strings.ContainsAny(a.AgentBranch, " \t\r\n") {
		return fmt.Errorf("%w: agent_branch required", ErrValidation)
	}
	if !strings.HasPrefix(a.TokenRef, "cred://") || len(a.TokenRef) <= len("cred://") ||
		strings.ContainsAny(a.TokenRef, " \t\r\n") {
		return fmt.Errorf("%w: token_ref must be cred://<entry>", ErrValidation)
	}
	if a.Concurrency < 0 {
		return fmt.Errorf("%w: concurrency must be >= 0 (0=unlimited)", ErrValidation)
	}
	return nil
}

// Patch carries optional account updates; owner/repo are immutable.
type Patch struct {
	Name        *string `json:"name,omitempty"`
	AgentBranch *string `json:"agent_branch,omitempty"`
	TokenRef    *string `json:"token_ref,omitempty"`
	Concurrency *int    `json:"concurrency,omitempty"`
	Enabled     *bool   `json:"enabled,omitempty"`
}

// Store is the single-writer JSON account store (dash process mutex +
// atomic write). Only refs are persisted, never token values.
type Store struct {
	path string
	mu   *sync.Mutex
}

// storeLocks holds one mutex per accounts file path for the process
// lifetime; distinct paths are config-bounded, so the map stays tiny.
// Dash builds a Store per request and the dispatch goroutine mutates
// through its own instance, so the lock must be shared by path, not
// per instance: otherwise an in-flight load-modify-save resurrects a
// deleted account and a second DELETE returns 200 instead of 404.
var storeLocks sync.Map // map[string]*sync.Mutex

func storeLock(path string) *sync.Mutex {
	key := path
	if abs, err := filepath.Abs(path); err == nil {
		key = abs
	}
	mu, _ := storeLocks.LoadOrStore(key, &sync.Mutex{})
	return mu.(*sync.Mutex)
}

func NewStore(path string) *Store {
	return &Store{path: path, mu: storeLock(path)}
}

type storeFile struct {
	Accounts []Account `json:"accounts"`
}

func (s *Store) loadLocked() ([]Account, error) {
	raw, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return []Account{}, nil
	}
	if err != nil {
		return nil, err
	}
	var f storeFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, fmt.Errorf("actionsdispatch: corrupt accounts file: %w", err)
	}
	if f.Accounts == nil {
		f.Accounts = []Account{}
	}
	return f.Accounts, nil
}

func (s *Store) saveLocked(list []Account) error {
	return fsutil.WriteJSONAtomic(s.path, storeFile{Accounts: list}, 0o600)
}

func (s *Store) List() ([]Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadLocked()
}

func newID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func (s *Store) Add(a Account) (Account, error) {
	if err := validate(a); err != nil {
		return Account{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list, err := s.loadLocked()
	if err != nil {
		return Account{}, err
	}
	for _, e := range list {
		if e.Owner == a.Owner && e.Repo == a.Repo && e.AgentBranch == a.AgentBranch {
			return Account{}, ErrDuplicate
		}
	}
	now := time.Now().UTC()
	a.ID, a.Health, a.Inflight = newID(), "UNKNOWN", 0
	a.LastRunID, a.LastRunURL, a.LastVerdict, a.LastFailAt = nil, nil, nil, nil
	a.CreatedAt, a.UpdatedAt = now, now
	if err := s.saveLocked(append(list, a)); err != nil {
		return Account{}, err
	}
	return a, nil
}

func (s *Store) Update(id string, p Patch) (Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	list, err := s.loadLocked()
	if err != nil {
		return Account{}, err
	}
	for i := range list {
		if list[i].ID != id {
			continue
		}
		a := list[i]
		if p.Name != nil {
			a.Name = *p.Name
		}
		if p.AgentBranch != nil {
			a.AgentBranch = *p.AgentBranch
		}
		if p.TokenRef != nil {
			a.TokenRef = *p.TokenRef
		}
		if p.Concurrency != nil {
			a.Concurrency = *p.Concurrency
		}
		if p.Enabled != nil {
			a.Enabled = *p.Enabled
		}
		if err := validate(a); err != nil {
			return Account{}, err
		}
		for _, e := range list {
			if e.ID != id && e.Owner == a.Owner && e.Repo == a.Repo && e.AgentBranch == a.AgentBranch {
				return Account{}, ErrDuplicate
			}
		}
		a.UpdatedAt = time.Now().UTC()
		list[i] = a
		return a, s.saveLocked(list)
	}
	return Account{}, ErrNotFound
}

func (s *Store) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	list, err := s.loadLocked()
	if err != nil {
		return err
	}
	out := list[:0]
	found := false
	for _, a := range list {
		if a.ID == id {
			found = true
			if a.Inflight > 0 {
				return fmt.Errorf("%w: account has %d inflight runs", ErrValidation, a.Inflight)
			}
			continue
		}
		out = append(out, a)
	}
	if !found {
		return ErrNotFound
	}
	return s.saveLocked(out)
}

// mutate applies fn to one account and persists (runtime projection updates).
func (s *Store) mutate(id string, fn func(*Account)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	list, err := s.loadLocked()
	if err != nil {
		return
	}
	for i := range list {
		if list[i].ID == id {
			fn(&list[i])
			list[i].UpdatedAt = time.Now().UTC()
			_ = s.saveLocked(list)
			return
		}
	}
}

// Pick selects the least-loaded enabled, non-down, non-full account.
// Concurrency 0 means unlimited: such accounts are never rejected by a
// local cap, only ordered by inflight count.
func Pick(list []Account) (Account, bool) {
	var cands []Account
	for _, a := range list {
		if !a.Enabled || a.Health == "down" {
			continue
		}
		if a.Concurrency > 0 && a.Inflight >= a.Concurrency {
			continue
		}
		cands = append(cands, a)
	}
	if len(cands) == 0 {
		return Account{}, false
	}
	sort.SliceStable(cands, func(i, j int) bool {
		oi, oj := occupancy(cands[i]), occupancy(cands[j])
		if oi != oj {
			return oi < oj
		}
		if cands[i].Inflight != cands[j].Inflight {
			return cands[i].Inflight < cands[j].Inflight
		}
		return failTime(cands[i]).Before(failTime(cands[j]))
	})
	return cands[0], true
}

func occupancy(a Account) float64 {
	if a.Concurrency <= 0 {
		return float64(a.Inflight) / 1000 // unlimited: always below any capped-full ratio
	}
	return float64(a.Inflight) / float64(a.Concurrency)
}

func failTime(a Account) time.Time {
	if a.LastFailAt == nil {
		return time.Time{}
	}
	return *a.LastFailAt
}

// TokenResolver resolves a cred ref to a token in memory for one dispatch.
// Implementations must not log or persist the value.
type TokenResolver func(ctx context.Context, ref, repo, branch string) (string, error)

// Result is one dispatch outcome; it never carries the token.
type Result struct {
	DispatchID string `json:"dispatch_id"`
	TaskID     string `json:"task_id"`
	AccountID  string `json:"account_id"`
	Account    string `json:"account"`
	RunID      int64  `json:"run_id,omitempty"`
	RunURL     string `json:"run_url,omitempty"`
	HeadSHA    string `json:"head_sha,omitempty"`
	Verdict    string `json:"verdict"` // done/blocked/unverified/failed
	Attempts   int    `json:"attempts"`
	Detail     string `json:"detail,omitempty"`
	// Relay is the successor judgement when this attempt did not finish
	// cleanly (envelope missing/timeout); nil on a clean done.
	Relay         *RelayDecision       `json:"relay,omitempty"`
	Runner        *RunnerSample        `json:"runner,omitempty"`
	ParallelLimit *ParallelLimitResult `json:"parallel_limit,omitempty"`
}

type Dispatcher struct {
	Store        *Store
	ResolveToken TokenResolver
	GitHubBase   string // default https://api.github.com; injectable for tests
	HTTPClient   *http.Client
	PollInterval time.Duration
	MaxPolls     int
	// Relay context for successor dispatches: checkpoint of the
	// predecessor and its attempt count, used to judge the next relay.
	Checkpoint          *Checkpoint
	Attempt             int
	RoundsWithoutHandle int
}

// DispatchSuccessor dispatches the relay successor for a checkpointed
// task: the task book is rebuilt with checkpoint context (done items are
// not redone) and the attempt count carries over for the relay cap.
func (d *Dispatcher) DispatchSuccessor(ctx context.Context, taskID, taskBook string, cp Checkpoint) (Result, error) {
	if cp.TaskID != taskID {
		return Result{}, fmt.Errorf("%w: checkpoint task_id %q != %q", ErrValidation, cp.TaskID, taskID)
	}
	rebuilt, err := cp.RebuildContext(taskBook)
	if err != nil {
		return Result{}, err
	}
	cpCopy := cp
	d.Checkpoint = &cpCopy
	d.Attempt = cp.Attempt
	return d.Dispatch(ctx, taskID, rebuilt)
}

// relayDecision judges what happens after an unfinished attempt and
// records it on the account projection for the dash relay chain.
func (d *Dispatcher) relayDecision(acct Account, signal RelaySignal) *RelayDecision {
	alternate := false
	if list, err := d.Store.List(); err == nil {
		for _, a := range list {
			if a.ID != acct.ID && a.Enabled && a.Health != "down" {
				alternate = true
			}
		}
	}
	dec := DecideRelay(RelayInput{TaskID: "", Attempt: d.Attempt, Signal: signal,
		Checkpoint: d.Checkpoint, RoundsWithoutHandle: d.RoundsWithoutHandle,
		AlternateAccount: alternate})
	d.Store.mutate(acct.ID, func(a *Account) {
		a.LastRelayAction, a.LastRelayReason, a.LastRelayAttempt = dec.Action, dec.Reason, d.Attempt
	})
	return &dec
}

func (d *Dispatcher) base() string {
	if d.GitHubBase != "" {
		return strings.TrimSuffix(d.GitHubBase, "/")
	}
	return "https://api.github.com"
}

func (d *Dispatcher) client() *http.Client {
	if d.HTTPClient != nil {
		return d.HTTPClient
	}
	return &http.Client{Timeout: 30 * time.Second}
}

type ghError struct {
	Status int
	Op     string
}

func (e *ghError) Error() string { return fmt.Sprintf("github %s: HTTP %d", e.Op, e.Status) }

// accountLevel reports failures attributable to the account (auth/rate/
// missing repo), which trigger switching to the next account.
func accountLevel(err error) bool {
	var ge *ghError
	if errors.As(err, &ge) {
		return ge.Status == 401 || ge.Status == 403 || ge.Status == 404 || ge.Status == 429
	}
	return false
}

// Dispatch pushes the task book to an account's agent branch (push triggers
// the session workflow), polls the run by head sha, and recovers the
// envelope artifact. Account-level failures switch accounts; an envelope
// verdict of blocked/unverified is returned as-is without switching.
func (d *Dispatcher) Dispatch(ctx context.Context, taskID, taskBook string) (Result, error) {
	if d.Store == nil || d.ResolveToken == nil {
		return Result{}, fmt.Errorf("actionsdispatch: dispatcher not configured")
	}
	dispatchID := NewDispatchID(taskID)
	tried := map[string]bool{}
	attempts := 0
	var lastErr error
	for {
		list, err := d.Store.List()
		if err != nil {
			return Result{}, err
		}
		var rest []Account
		for _, a := range list {
			if !tried[a.ID] {
				rest = append(rest, a)
			}
		}
		acct, ok := Pick(rest)
		if !ok {
			if attempts == 0 {
				return Result{DispatchID: dispatchID, TaskID: taskID, Verdict: "failed"}, ErrNoAccount
			}
			return Result{DispatchID: dispatchID, TaskID: taskID, Verdict: "failed", Attempts: attempts,
				Detail: "all accounts failed"}, lastErr
		}
		tried[acct.ID] = true
		attempts++
		res, err := d.attempt(ctx, acct, dispatchID, taskID, taskBook)
		res.Attempts = attempts
		if err == nil {
			return res, nil
		}
		lastErr = err
		if !accountLevel(err) && !errors.Is(err, errResolve) {
			return res, err
		}
		// account-level failure: health already marked in attempt; try next.
		if ctx.Err() != nil {
			return res, ctx.Err()
		}
	}
}

var errResolve = errors.New("actionsdispatch: token resolve failed")

func (d *Dispatcher) attempt(ctx context.Context, acct Account, dispatchID, taskID, taskBook string) (Result, error) {
	res := Result{DispatchID: dispatchID, TaskID: taskID, AccountID: acct.ID, Account: acct.Name, Verdict: "failed"}
	token, err := d.ResolveToken(ctx, acct.TokenRef, acct.RepoFull(), acct.AgentBranch)
	if err != nil {
		d.markFail(acct.ID, "down")
		return res, fmt.Errorf("%w: %s", errResolve, acct.TokenRef)
	}
	d.Store.mutate(acct.ID, func(a *Account) { a.Inflight++ })
	defer d.Store.mutate(acct.ID, func(a *Account) {
		if a.Inflight > 0 {
			a.Inflight--
		}
	})

	headSHA, err := d.pushTask(ctx, token, acct, dispatchID, taskBook)
	if err != nil {
		d.markFail(acct.ID, healthFor(err))
		res.Detail = err.Error()
		return res, err
	}
	res.HeadSHA = headSHA
	run, err := d.pollRun(ctx, token, acct, headSHA)
	if err != nil {
		res.Detail = err.Error()
		res.Verdict = "unverified"
		res.Relay = d.relayDecision(acct, SignalTimeout)
		return res, nil // timeout/unknown is unverified, never fake done/failed switch
	}
	res.RunID, res.RunURL = run.ID, run.HTMLURL
	env, err := d.collectEnvelopeDetail(ctx, token, acct, run.ID, taskID, taskBook)
	if err != nil {
		res.Verdict = "unverified"
		res.Detail = err.Error()
		res.Relay = d.relayDecision(acct, SignalEnvelopeMissing)
	} else {
		res.Verdict = env.Verdict
		res.Detail = env.Detail
		if env.Runner.MemTotalMB > 0 || env.Runner.SessionRSSPeakMB > 0 {
			runner := env.Runner
			res.Runner = &runner
		}
	}
	d.Store.mutate(acct.ID, func(a *Account) {
		id, v, u := run.ID, res.Verdict, run.HTMLURL
		a.LastRunID, a.LastRunURL, a.LastVerdict = &id, &u, &v
		if res.Verdict == "done" {
			a.Health = "ok"
		}
		if res.Runner != nil {
			total, avail := res.Runner.MemTotalMB, res.Runner.MemAvailMB
			cores, peak := res.Runner.CPUCores, res.Runner.SessionRSSPeakMB
			a.LastRunnerMemTotalMB, a.LastRunnerMemAvailMB = &total, &avail
			a.LastRunnerCPUCores, a.LastSessionRSSPeakMB = &cores, &peak
			a.RunnerSamples++
			limit := ParallelLimit(avail, peak, a.RunnerSamples, DefaultSafetyFactor)
			a.LastParallelLimitState = limit.State
			if limit.State == "ok" {
				a.LastParallelLimit = &limit.Limit
			} else {
				a.LastParallelLimit = nil
			}
			res.ParallelLimit = &limit
		}
	})
	return res, nil
}

func healthFor(err error) string {
	var ge *ghError
	if errors.As(err, &ge) && ge.Status == 429 {
		return "degraded"
	}
	return "down"
}

func (d *Dispatcher) markFail(id, health string) {
	now := time.Now().UTC()
	d.Store.mutate(id, func(a *Account) { a.Health, a.LastFailAt = health, &now })
}

func (d *Dispatcher) gh(ctx context.Context, token, method, path string, body any, out any) error {
	var rdr io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rdr = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, d.base()+path, rdr)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("Content-Type", "application/json")
	resp, err := d.client().Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &ghError{Status: resp.StatusCode, Op: method + " " + path}
	}
	if out != nil {
		return json.Unmarshal(raw, out)
	}
	return nil
}

func (d *Dispatcher) pushTask(ctx context.Context, token string, acct Account, dispatchID, taskBook string) (string, error) {
	path := fmt.Sprintf("/repos/%s/%s/contents/tasks/%s.md", acct.Owner, acct.Repo, url.PathEscape(dispatchID))
	// Existing file (idempotent retry) needs its sha for update.
	var existing struct {
		SHA string `json:"sha"`
	}
	_ = d.gh(ctx, token, http.MethodGet, path+"?ref="+url.QueryEscape(acct.AgentBranch), nil, &existing)
	body := map[string]any{
		"message": "actions dispatch " + dispatchID,
		"content": base64.StdEncoding.EncodeToString([]byte(taskBook)),
		"branch":  acct.AgentBranch,
	}
	if existing.SHA != "" {
		body["sha"] = existing.SHA
	}
	var out struct {
		Commit struct {
			SHA string `json:"sha"`
		} `json:"commit"`
	}
	if err := d.gh(ctx, token, http.MethodPut, path, body, &out); err != nil {
		return "", err
	}
	if out.Commit.SHA == "" {
		return "", fmt.Errorf("actionsdispatch: push returned no commit sha")
	}
	return out.Commit.SHA, nil
}

type workflowRun struct {
	ID         int64  `json:"id"`
	Name       string `json:"name"`
	Path       string `json:"path"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
	HeadSHA    string `json:"head_sha"`
	HTMLURL    string `json:"html_url"`
}

// isSessionRun identifies the session workflow run. A push to the agent
// branch also triggers ci runs on the same head_sha (2027-01-02 实测:
// ci completed first, no artifact, envelope falsely missing), so only
// session runs may be picked. Runs with neither path nor name (legacy
// fakes) are unknown, not non-session.
func (r workflowRun) isSessionRun() (session, known bool) {
	if strings.HasSuffix(r.Path, ".github/workflows/session.yml") || strings.EqualFold(r.Name, "session") {
		return true, true
	}
	return false, r.Path != "" || r.Name != ""
}

// pickSessionRun returns the completed session run for headSHA. It waits
// (ok=false) while a session run is still running or only identified
// non-session runs (ci) have appeared; an unknown-identity completed run
// is accepted only when no identified run exists at all.
func pickSessionRun(runs []workflowRun, headSHA string) (workflowRun, bool) {
	var unknown *workflowRun
	identified := false
	for i := range runs {
		run := runs[i]
		if run.HeadSHA != headSHA {
			continue
		}
		session, known := run.isSessionRun()
		if session {
			if run.Status == "completed" {
				return run, true
			}
			identified = true
			continue
		}
		if known {
			identified = true
			continue
		}
		if run.Status == "completed" && unknown == nil {
			cp := run
			unknown = &cp
		}
	}
	if unknown != nil && !identified {
		return *unknown, true
	}
	return workflowRun{}, false
}

func (d *Dispatcher) pollRun(ctx context.Context, token string, acct Account, headSHA string) (workflowRun, error) {
	interval := d.PollInterval
	if interval <= 0 {
		interval = 5 * time.Second
	}
	maxPolls := d.MaxPolls
	if maxPolls <= 0 {
		maxPolls = 360
	}
	path := fmt.Sprintf("/repos/%s/%s/actions/runs?head_sha=%s", acct.Owner, acct.Repo, url.QueryEscape(headSHA))
	for i := 0; i < maxPolls; i++ {
		var out struct {
			Runs []workflowRun `json:"workflow_runs"`
		}
		if err := d.gh(ctx, token, http.MethodGet, path, nil, &out); err != nil {
			return workflowRun{}, err
		}
		if run, ok := pickSessionRun(out.Runs, headSHA); ok {
			return run, nil
		}
		select {
		case <-ctx.Done():
			return workflowRun{}, ctx.Err()
		case <-time.After(interval):
		}
	}
	return workflowRun{}, fmt.Errorf("actionsdispatch: run not completed within poll budget")
}

type envelopeInfo struct {
	Verdict string
	Detail  string
	Runner  RunnerSample
}

func (d *Dispatcher) collectEnvelope(ctx context.Context, token string, acct Account, runID int64, taskID string) (string, error) {
	info, err := d.collectEnvelopeDetail(ctx, token, acct, runID, taskID, "")
	return info.Verdict, err
}

// collectEnvelopeDetail additionally applies the BDD gate using the task
// book: a task book carrying scenario_ref may only land done when the
// envelope proves scenario_count>0, trace_coverage>=100, then_hash set
// and author!=executor; otherwise done is downgraded to unverified with
// a "bdd gate" detail. Legacy task books without scenario_ref are not
// gated (keeps the S9 dispatch path working).
func (d *Dispatcher) collectEnvelopeDetail(ctx context.Context, token string, acct Account, runID int64, taskID, taskBook string) (envelopeInfo, error) {
	var out struct {
		Artifacts []struct {
			ID                 int64  `json:"id"`
			Name               string `json:"name"`
			ArchiveDownloadURL string `json:"archive_download_url"`
		} `json:"artifacts"`
	}
	path := fmt.Sprintf("/repos/%s/%s/actions/runs/%d/artifacts", acct.Owner, acct.Repo, runID)
	if err := d.gh(ctx, token, http.MethodGet, path, nil, &out); err != nil {
		return envelopeInfo{}, err
	}
	for _, art := range out.Artifacts {
		if !strings.Contains(art.Name, "envelope") && !strings.Contains(art.Name, "session") {
			continue
		}
		info, err := d.downloadEnvelopeDetail(ctx, token, art.ArchiveDownloadURL, taskID, taskBook)
		if err == nil {
			return info, nil
		}
		return envelopeInfo{}, err
	}
	return envelopeInfo{}, fmt.Errorf("actionsdispatch: envelope artifact missing")
}

// envelopeBDD is the BDD slice of a session envelope (actions-bdd-machine).
type envelopeBDD struct {
	TaskID         string  `json:"task_id"`
	Verdict        string  `json:"verdict"`
	RunnerSample
	ScenarioRef    string  `json:"scenario_ref"`
	ScenarioCount  int     `json:"scenario_count"`
	TraceCoverage  float64 `json:"trace_coverage"`
	ThenHash       string  `json:"then_hash"`
	Author         string  `json:"author"`
	Executor       string  `json:"executor"`
}

var taskBookField = map[string]*regexp.Regexp{
	"scenario_ref":    regexp.MustCompile(`(?m)^scenario_ref:\s*(\S+)\s*$`),
	"scenario_author": regexp.MustCompile(`(?m)^scenario_author:\s*(\S+)\s*$`),
	"executor":        regexp.MustCompile(`(?m)^executor:\s*(\S+)\s*$`),
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func taskBookValue(taskBook, key string) string {
	m := taskBookField[key].FindStringSubmatch(taskBook)
	if m == nil {
		return ""
	}
	return m[1]
}

// bddGateVerdict downgrades an unproven done to unverified. It returns
// the verdict and a detail (empty when the gate passes or does not apply).
func bddGateVerdict(taskBook string, env envelopeBDD) (string, string) {
	if env.Verdict != "done" {
		return env.Verdict, ""
	}
	if taskBookValue(taskBook, "scenario_ref") == "" && env.ScenarioRef == "" {
		return env.Verdict, "" // legacy: no scenario_ref, not gated
	}
	author := firstNonEmpty(env.Author, taskBookValue(taskBook, "scenario_author"))
	executor := firstNonEmpty(env.Executor, taskBookValue(taskBook, "executor"))
	var reasons []string
	if env.ScenarioCount <= 0 {
		reasons = append(reasons, fmt.Sprintf("scenario_count=%d", env.ScenarioCount))
	}
	if env.TraceCoverage < 100 {
		reasons = append(reasons, fmt.Sprintf("trace_coverage=%v<100", env.TraceCoverage))
	}
	if env.ThenHash == "" {
		reasons = append(reasons, "then_hash missing")
	}
	if author == "" || executor == "" || author == executor {
		reasons = append(reasons, fmt.Sprintf("author=%q executor=%q must differ", author, executor))
	}
	if len(reasons) == 0 {
		return env.Verdict, ""
	}
	return "unverified", "bdd gate: " + strings.Join(reasons, "; ")
}

func (d *Dispatcher) downloadEnvelope(ctx context.Context, token, dlURL, taskID string) (string, error) {
	info, err := d.downloadEnvelopeDetail(ctx, token, dlURL, taskID, "")
	return info.Verdict, err
}

func (d *Dispatcher) downloadEnvelopeDetail(ctx context.Context, token, dlURL, taskID, taskBook string) (envelopeInfo, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, dlURL, nil)
	if err != nil {
		return envelopeInfo{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := d.client().Do(req)
	if err != nil {
		return envelopeInfo{}, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return envelopeInfo{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return envelopeInfo{}, &ghError{Status: resp.StatusCode, Op: "artifact download"}
	}
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return envelopeInfo{}, fmt.Errorf("actionsdispatch: artifact not a zip")
	}
	for _, f := range zr.File {
		if !strings.HasSuffix(f.Name, "envelope.json") {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return envelopeInfo{}, err
		}
		data, err := io.ReadAll(io.LimitReader(rc, 4<<20))
		_ = rc.Close()
		if err != nil {
			return envelopeInfo{}, err
		}
		var env envelopeBDD
		if err := json.Unmarshal(data, &env); err != nil {
			return envelopeInfo{}, fmt.Errorf("actionsdispatch: envelope malformed")
		}
		if env.TaskID != "" && env.TaskID != taskID {
			return envelopeInfo{}, fmt.Errorf("actionsdispatch: envelope task_id mismatch")
		}
		switch env.Verdict {
		case "done", "blocked", "unverified":
			verdict, detail := bddGateVerdict(taskBook, env)
			return envelopeInfo{Verdict: verdict, Detail: detail, Runner: env.RunnerSample}, nil
		default:
			return envelopeInfo{}, fmt.Errorf("actionsdispatch: envelope verdict %q unknown", env.Verdict)
		}
	}
	return envelopeInfo{}, fmt.Errorf("actionsdispatch: envelope.json missing in artifact")
}

// NewDispatchID mints a dispatch id anchored to the task id.
func NewDispatchID(taskID string) string { return taskID + "-" + newID()[:8] }

// DispatchTo dispatches to one named account only (dash dispatch-test):
// no account switching, the result is that account's own verdict.
func (d *Dispatcher) DispatchTo(ctx context.Context, accountID, dispatchID, taskID, taskBook string) (Result, error) {
	if d.Store == nil || d.ResolveToken == nil {
		return Result{}, fmt.Errorf("actionsdispatch: dispatcher not configured")
	}
	list, err := d.Store.List()
	if err != nil {
		return Result{}, err
	}
	for _, acct := range list {
		if acct.ID != accountID {
			continue
		}
		if !acct.Enabled {
			return Result{DispatchID: dispatchID, TaskID: taskID, AccountID: acct.ID, Verdict: "failed"},
				fmt.Errorf("%w: account disabled", ErrValidation)
		}
		res, err := d.attempt(ctx, acct, dispatchID, taskID, taskBook)
		res.Attempts = 1
		return res, err
	}
	return Result{DispatchID: dispatchID, TaskID: taskID, Verdict: "failed"}, ErrNotFound
}
