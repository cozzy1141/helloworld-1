package dash

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/actionsdispatch"
)

// Single-token add (user order 2027-01-02: form shrinks to one field, code
// derives the rest via GitHub). The token exists only in this request's
// memory and the broker vault write; dash stores cred://github/<owner>
// only, and the value never reaches disk, logs, audit, or the response.

type tokenStepError struct {
	status int
	msg    string
}

func (e *tokenStepError) Error() string { return e.msg }

func stepErr(status int, format string, args ...any) *tokenStepError {
	return &tokenStepError{status: status, msg: fmt.Sprintf(format, args...)}
}

// actionsPutToken writes the token into the cred vault via the broker
// 0600 admin socket: kind=github-actions, ops=[dispatch], policy pinned
// to the derived repo and feature-agent-* refs. replace=true makes a
// repeat owner a rotate, never a conflict.
func (c *Collector) actionsPutToken(ctx context.Context, name, owner, repo, token string) error {
	if c.cfg.ActionsTokenPutter != nil {
		return c.cfg.ActionsTokenPutter(ctx, name, owner, repo, token)
	}
	socket := c.credsBrokerSocket()
	if socket == "" {
		return fmt.Errorf("cred-broker socket not configured")
	}
	client := newBrokerKeystoreClient(socket)
	status, raw, err := client.do(http.MethodPost, "/v1/keystore/put", map[string]any{
		"actor": "dash-actions", "replace": true, "name": name,
		"kind": "github-actions", "secret": token,
		"ops": []string{"dispatch"}, "repos": []string{owner + "/" + repo},
		"refs": []string{"refs/heads/feature-agent-*"},
	})
	if err != nil {
		return err
	}
	var out struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || status != http.StatusOK || !out.OK {
		msg := out.Error
		if msg == "" {
			msg = fmt.Sprintf("broker put HTTP %d", status)
		}
		return fmt.Errorf("%s", msg)
	}
	return nil
}

func (c *Collector) githubBase() string {
	if c.cfg.ActionsGitHubBaseURL != "" {
		return strings.TrimSuffix(c.cfg.ActionsGitHubBaseURL, "/")
	}
	return "https://api.github.com"
}

// githubGET is one authenticated GitHub API read with the just-pasted
// token. Errors name the step; the token is never in the message.
func (c *Collector) githubGET(ctx context.Context, token, step, path string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.githubBase()+path, nil)
	if err != nil {
		return stepErr(http.StatusBadGateway, "%s：请求构造失败", step)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return stepErr(http.StatusBadGateway, "%s：GitHub 不可达（%v），未落库", step, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return stepErr(http.StatusBadRequest, "%s：token 无效或权限不足（GitHub HTTP %d），换有效 token 重试，未落库", step, resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return stepErr(http.StatusBadGateway, "%s：GitHub HTTP %d，未落库", step, resp.StatusCode)
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			return stepErr(http.StatusBadGateway, "%s：GitHub 响应不可解析，未落库", step)
		}
	}
	return nil
}

// pickAgentBranch prefers feature-agent-pi, then feature-agent-test, then
// the first other feature-agent-* (sorted, deterministic).
func pickAgentBranch(branches []string) string {
	var agents []string
	for _, b := range branches {
		if strings.HasPrefix(b, "feature-agent-") {
			agents = append(agents, b)
		}
	}
	sort.Strings(agents)
	for _, want := range []string{"feature-agent-pi", "feature-agent-test"} {
		for _, b := range agents {
			if b == want {
				return b
			}
		}
	}
	if len(agents) > 0 {
		return agents[0]
	}
	return ""
}

func (c *Collector) repoBranches(ctx context.Context, token, owner, repo string) ([]string, error) {
	var out []struct {
		Name string `json:"name"`
	}
	path := fmt.Sprintf("/repos/%s/%s/branches?per_page=100", url.PathEscape(owner), url.PathEscape(repo))
	if err := c.githubGET(ctx, token, "列分支 "+owner+"/"+repo, path, &out); err != nil {
		return nil, err
	}
	names := make([]string, 0, len(out))
	for _, b := range out {
		names = append(names, b.Name)
	}
	return names, nil
}

func (c *Collector) hasSessionWorkflow(ctx context.Context, token, owner, repo, branch string) bool {
	path := fmt.Sprintf("/repos/%s/%s/contents/.github/workflows/session.yml?ref=%s",
		url.PathEscape(owner), url.PathEscape(repo), url.QueryEscape(branch))
	return c.githubGET(ctx, token, "查 workflow", path, nil) == nil
}

// probeRepo returns the agent branch for one repo, or "" when the repo is
// not an agent repo (no feature-agent-* branch, or that branch carries no
// session workflow). wantBranch pins the branch when the user overrode it.
func (c *Collector) probeRepo(ctx context.Context, token, owner, repo, wantBranch string) (string, error) {
	branches, err := c.repoBranches(ctx, token, owner, repo)
	if err != nil {
		return "", err
	}
	branch := wantBranch
	if branch == "" {
		branch = pickAgentBranch(branches)
		if branch == "" {
			return "", nil
		}
	} else {
		found := false
		for _, b := range branches {
			if b == branch {
				found = true
			}
		}
		if !found {
			return "", stepErr(http.StatusBadRequest, "分支 %s 在 %s/%s 不存在，未落库", branch, owner, repo)
		}
	}
	if !c.hasSessionWorkflow(ctx, token, owner, repo, branch) {
		if wantBranch != "" {
			return "", stepErr(http.StatusBadRequest, "分支 %s 缺 session workflow（.github/workflows/session.yml），未落库", branch)
		}
		return "", nil
	}
	return branch, nil
}

// deriveActionsAccount turns a token into owner/repo/branch. Repo
// preference: explicit override, then helloworld-1, then the first owned
// repo with a feature-agent-* branch carrying the session workflow.
func (c *Collector) deriveActionsAccount(ctx context.Context, token, wantRepo, wantBranch string) (owner, repo, branch string, err error) {
	var user struct {
		Login string `json:"login"`
	}
	if err := c.githubGET(ctx, token, "识别账号 GET /user", "/user", &user); err != nil {
		return "", "", "", err
	}
	owner = strings.TrimSpace(user.Login)
	if owner == "" {
		return "", "", "", stepErr(http.StatusBadGateway, "识别账号 GET /user：响应无 login，未落库")
	}
	if wantRepo != "" {
		repo = strings.TrimPrefix(wantRepo, owner+"/")
		branch, err = c.probeRepo(ctx, token, owner, repo, wantBranch)
		if err != nil {
			return "", "", "", err
		}
		if branch == "" {
			return "", "", "", stepErr(http.StatusBadRequest, "仓 %s/%s 无 feature-agent-* 分支或分支缺 session workflow，未落库", owner, repo)
		}
		return owner, repo, branch, nil
	}
	var repos []struct {
		Name  string `json:"name"`
		Owner struct {
			Login string `json:"login"`
		} `json:"owner"`
	}
	if err := c.githubGET(ctx, token, "列仓库 GET /user/repos", "/user/repos?per_page=100&affiliation=owner", &repos); err != nil {
		return "", "", "", err
	}
	var names []string
	for _, r := range repos {
		if r.Owner.Login == owner {
			names = append(names, r.Name)
		}
	}
	sort.SliceStable(names, func(i, j int) bool {
		return names[i] == "helloworld-1" && names[j] != "helloworld-1"
	})
	for _, name := range names {
		branch, err = c.probeRepo(ctx, token, owner, name, wantBranch)
		if err != nil {
			if wantBranch != "" {
				continue
			}
			return "", "", "", err
		}
		if branch != "" {
			return owner, name, branch, nil
		}
	}
	return "", "", "", stepErr(http.StatusBadRequest,
		"账号 %s 下没找到 agent 仓（需含 feature-agent-* 分支且该分支有 .github/workflows/session.yml），未落库", owner)
}

func (c *Collector) handleAddToken(w http.ResponseWriter, r *http.Request, store *actionsdispatch.Store, req actionsRequest) {
	fail := func(status int, err error) {
		c.audit(r, "actions.add-token", "", false, err.Error())
		writeJSONStatus(w, status, map[string]any{"ok": false, "error": err.Error()})
	}
	token := strings.TrimSpace(req.Token)
	if token == "" {
		fail(http.StatusBadRequest, stepErr(http.StatusBadRequest, "token 必填：粘贴 GitHub token 后点添加账号"))
		return
	}
	conc := 0
	if req.Concurrency != nil {
		conc = *req.Concurrency
	}
	if conc < 0 {
		fail(http.StatusBadRequest, stepErr(http.StatusBadRequest, "并发上限须为 ≥0 整数（0 = 不限）"))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	owner, repo, branch, err := c.deriveActionsAccount(ctx, token, strings.TrimSpace(req.Repo), strings.TrimSpace(req.AgentBranch))
	if err != nil {
		fail(stepStatus(err), err)
		return
	}
	name := "github/" + owner
	if err := c.actionsPutToken(ctx, name, owner, repo, token); err != nil {
		fail(http.StatusBadGateway, stepErr(http.StatusBadGateway, "token 入库失败（broker vault）：%v，未落账号", err))
		return
	}
	token = ""
	ref := "cred://" + name
	acct, rotated, err := upsertActionsAccount(store, owner, repo, branch, ref, conc)
	if err != nil {
		fail(statusForActionsErr(err), err)
		return
	}
	c.audit(r, "actions.add-token", acct.ID, true, acct.RepoFull()+" "+branch)
	writeActionsAccounts(w, store, acct, map[string]any{
		"checks": actionsTokenChecks(owner, repo, branch, ref), "rotated": rotated})
}

// upsertActionsAccount adds a new account or, for a repeat owner+repo,
// rotates the existing row in place (branch/ref/concurrency refreshed,
// enabled) instead of returning a duplicate conflict.
func upsertActionsAccount(store *actionsdispatch.Store, owner, repo, branch, ref string, conc int) (actionsdispatch.Account, bool, error) {
	list, err := store.List()
	if err != nil {
		return actionsdispatch.Account{}, false, err
	}
	for _, a := range list {
		if a.Owner == owner && a.Repo == repo {
			enabled := true
			acct, err := store.Update(a.ID, actionsdispatch.Patch{
				AgentBranch: &branch, TokenRef: &ref, Concurrency: &conc, Enabled: &enabled})
			return acct, true, err
		}
	}
	acct, err := store.Add(actionsdispatch.Account{
		Name: owner, Owner: owner, Repo: repo, AgentBranch: branch,
		TokenRef: ref, Concurrency: conc, Enabled: true})
	return acct, false, err
}

// stepStatus maps a derivation step error to its HTTP status (502 default).
func stepStatus(err error) int {
	if se, ok := err.(*tokenStepError); ok {
		return se.status
	}
	return http.StatusBadGateway
}

// actionsTokenChecks is the add-time probe echo: every step that derived
// the account, all real (unlike the legacy ref-only UNKNOWN checks).
func actionsTokenChecks(owner, repo, branch, ref string) []map[string]any {
	steps := []struct{ name, detail string }{
		{"user", owner}, {"repo", owner + "/" + repo}, {"branch", branch},
		{"workflow", ".github/workflows/session.yml"}, {"vault", ref},
	}
	checks := make([]map[string]any, 0, len(steps))
	for _, st := range steps {
		checks = append(checks, map[string]any{"name": st.name, "ok": true, "status": "ok", "detail": st.detail})
	}
	return checks
}
