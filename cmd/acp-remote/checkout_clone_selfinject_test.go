package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/credtools"
)

// envGitConfigPairs flattens GIT_CONFIG_COUNT/KEY_n/VALUE_n into ordered
// key=value entries (order matters: credential.helper is append-semantics, so
// a reset entry must precede the target helper).
func envGitConfigPairs(t *testing.T, env map[string]string) [][2]string {
	t.Helper()
	n, err := strconv.Atoi(env["GIT_CONFIG_COUNT"])
	if err != nil {
		t.Fatalf("GIT_CONFIG_COUNT=%q: %v (env=%v)", env["GIT_CONFIG_COUNT"], err, env)
	}
	pairs := make([][2]string, 0, n)
	for i := 0; i < n; i++ {
		k, okK := env[fmt.Sprintf("GIT_CONFIG_KEY_%d", i)]
		v, okV := env[fmt.Sprintf("GIT_CONFIG_VALUE_%d", i)]
		if !okK || !okV {
			t.Fatalf("missing GIT_CONFIG_KEY_%d/VALUE_%d in %v", i, i, env)
		}
		pairs = append(pairs, [2]string{k, v})
	}
	return pairs
}

func pairValues(pairs [][2]string, key string) []string {
	var out []string
	for _, p := range pairs {
		if p[0] == key {
			out = append(out, p[1])
		}
	}
	return out
}

func TestCheckoutCloneEnvBrokerModeSelfInjects(t *testing.T) {
	const sentinel = "cbt_sentinel_must_not_leak"
	t.Setenv(credtools.EnvCredToken, sentinel)
	t.Setenv(credtools.EnvCredURL, "https://broker.smoke.test/v1/cred")
	t.Setenv(credtools.EnvDirectFetch, "")

	env, mode := checkoutCloneEnv("stickland1101/bridge.git")
	if mode != "broker" {
		t.Fatalf("mode=%q want broker", mode)
	}
	if env["GIT_TERMINAL_PROMPT"] != "0" {
		t.Fatalf("GIT_TERMINAL_PROMPT=%q", env["GIT_TERMINAL_PROMPT"])
	}
	if env[credtools.EnvCredURL] != "https://broker.smoke.test/v1/cred" {
		t.Fatalf("BRIDGE_CRED_URL=%q", env[credtools.EnvCredURL])
	}
	if _, ok := env[credtools.EnvCredToken]; ok {
		t.Fatalf("env must never carry %s", credtools.EnvCredToken)
	}
	for k, v := range env {
		if strings.Contains(v, sentinel) || strings.Contains(k, sentinel) {
			t.Fatalf("token value leaked into env %s=%s", k, v)
		}
	}
	pairs := envGitConfigPairs(t, env)
	prefix, ok := credtools.BrokerRemotePrefix("https://broker.smoke.test/v1/cred")
	if !ok {
		t.Fatal("BrokerRemotePrefix rejected smoke broker URL")
	}
	// Repo-exact (longer) insteadOf: a same-prefix generic entry does not
	// reliably override a stale lease-global gitconfig.
	exactKey := "url." + prefix + "stickland1101/bridge.git.insteadOf"
	got := pairValues(pairs, exactKey)
	if len(got) != 2 || got[0] != "https://github.com/stickland1101/bridge.git" ||
		got[1] != "git@github.com:stickland1101/bridge.git" {
		t.Fatalf("exact insteadOf pairs=%v", got)
	}
	// credential.helper appends: reset entry must come before the target.
	if h := pairValues(pairs, "credential.helper"); len(h) != 2 || h[0] != "" || h[1] != "!cred-git-helper" {
		t.Fatalf("credential.helper=%v want [\"\" !cred-git-helper]", h)
	}
}

func TestCheckoutCloneEnvDirectModeNoInsteadOf(t *testing.T) {
	env, mode := checkoutCloneEnvFor("stickland1101/bridge.git", "", "https://broker.smoke.test/v1/cred", true)
	if mode != "direct" {
		t.Fatalf("mode=%q want direct", mode)
	}
	pairs := envGitConfigPairs(t, env)
	for _, p := range pairs {
		if strings.HasSuffix(p[0], ".insteadOf") {
			t.Fatalf("direct mode must not inject insteadOf, got %s=%s", p[0], p[1])
		}
	}
	if h := pairValues(pairs, "credential.https://github.com.helper"); len(h) != 2 || h[0] != "" || h[1] != "!cred-git-helper --direct" {
		t.Fatalf("host-scoped direct helper=%v want [\"\" \"!cred-git-helper --direct\"]", h)
	}
	if u := pairValues(pairs, "credential.https://github.com.useHttpPath"); len(u) != 1 || u[0] != "true" {
		t.Fatalf("useHttpPath=%v", u)
	}
	if h := pairValues(pairs, "credential.helper"); len(h) != 2 || h[0] != "" || h[1] != "!cred-git-helper" {
		t.Fatalf("generic credential.helper=%v want reset+helper (broker pushurl form)", h)
	}
	if _, ok := env[credtools.EnvCredToken]; ok {
		t.Fatalf("env must never carry %s", credtools.EnvCredToken)
	}
}

func TestCheckoutCloneEnvDirectSwitch(t *testing.T) {
	t.Setenv(credtools.EnvCredURL, "https://broker.smoke.test/v1/cred")

	t.Setenv(credtools.EnvDirectFetch, "on")
	env, mode := checkoutCloneEnv("stickland1101/bridge.git")
	if mode != "direct" {
		t.Fatalf("BRIDGE_CRED_DIRECT_FETCH=on mode=%q want direct", mode)
	}
	for _, p := range envGitConfigPairs(t, env) {
		if strings.HasSuffix(p[0], ".insteadOf") {
			t.Fatalf("direct-fetch on: insteadOf injected %s", p[0])
		}
	}

	// BRIDGE_CRED_DIRECT is the old mint path and must not select direct mode.
	t.Setenv(credtools.EnvDirectFetch, "")
	t.Setenv(credtools.EnvCredDirect, "on")
	env, mode = checkoutCloneEnv("stickland1101/bridge.git")
	if mode != "broker" {
		t.Fatalf("BRIDGE_CRED_DIRECT=on alone mode=%q want broker", mode)
	}
	found := false
	for _, p := range envGitConfigPairs(t, env) {
		if strings.HasSuffix(p[0], ".insteadOf") {
			found = true
		}
	}
	if !found {
		t.Fatal("broker mode must inject exact insteadOf")
	}
}

// runCloneScript executes the production script with a fully scrubbed
// environment: temp HOME, GIT_CONFIG_NOSYSTEM=1, restricted PATH, no host
// GIT_CONFIG_*/BRIDGE_CRED_* leakage. extraEnv is applied before the Exec env
// map (which wins on duplicate keys).
func runCloneScript(t *testing.T, home, path string, extraEnv []string, env map[string]string, dir, origin, push string) (int, string) {
	t.Helper()
	cmd := exec.Command("/bin/sh", "-c", checkoutCloneScript, "sh", dir, origin, push)
	cmd.Env = []string{
		"HOME=" + home,
		"GIT_CONFIG_NOSYSTEM=1",
		"PATH=" + path,
		// Dead proxy: any accidental real-network attempt fails fast and
		// deterministically; file:// rewrites bypass it.
		"https_proxy=http://127.0.0.1:1",
		"http_proxy=http://127.0.0.1:1",
		"HTTPS_PROXY=http://127.0.0.1:1",
		"HTTP_PROXY=http://127.0.0.1:1",
	}
	cmd.Env = append(cmd.Env, extraEnv...)
	for k, v := range env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	out, err := cmd.CombinedOutput()
	code := 0
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			t.Fatalf("run clone script: %v", err)
		}
	}
	return code, string(out)
}

func fakeBin(t *testing.T, dir, name, body string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

// Fixture metric: with no lease-global injection at all (empty HOME,
// GIT_CONFIG_NOSYSTEM=1, scrubbed env), the old Exec env
// (GIT_TERMINAL_PROMPT only) cannot land a checkout; the self-injected env
// lands every repo. The broker prefix is translated to a file:// prefix over
// local bare repos (the test equivalent of the broker git entry; no
// GIT_CONFIG_GLOBAL rewrite is involved). Before 0/4, after 4/4. The
// after-state also has no helper binary and no token, proving a reachable
// clone is not killed by missing injection state.
func TestCheckoutCloneSelfInjectFixtureNoGlobalConfig(t *testing.T) {
	root := t.TempDir()
	upstream := filepath.Join(root, "upstream")
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	names := []string{"bridge", "colab-lab", "one-agent", "newapi"}
	for _, name := range names {
		seedBareRepo(t, upstream, name)
	}
	const brokerURL = "https://broker.smoke.test/v1/cred"
	beforeEnv := map[string]string{"GIT_TERMINAL_PROMPT": "0"} // pre-C9 Exec env

	beforeOK, afterOK := 0, 0
	for _, name := range names {
		repo := "stickland1101/" + name + ".git"
		origin := "https://github.com/" + repo
		push := brokerURL + credtools.BrokerGitEntryPath + repo
		afterEnv, mode := checkoutCloneEnvFor(repo, "file://"+upstream+"/", brokerURL, false)
		if mode != "broker" {
			t.Fatalf("mode=%q", mode)
		}

		beforeDir := filepath.Join(root, "before", name)
		code, out := runCloneScript(t, home, "/usr/bin:/bin", nil, beforeEnv, beforeDir, origin, push)
		if code == 0 {
			beforeOK++
			t.Errorf("%s: before-state (no injection) unexpectedly landed: %s", name, out)
		}
		if _, err := os.Stat(filepath.Join(beforeDir, ".git")); err == nil {
			t.Errorf("%s: before-state left a .git behind", name)
		}

		afterDir := filepath.Join(root, "after", name)
		code, out = runCloneScript(t, home, "/usr/bin:/bin", nil, afterEnv, afterDir, origin, push)
		if code != 0 {
			t.Errorf("%s: self-injected clone failed rc=%d out=%s", name, code, out)
			continue
		}
		afterOK++
		if !strings.Contains(out, "injection_state=") {
			t.Errorf("%s: clone output lacks injection_state evidence: %s", name, out)
		}
		if head, err := exec.Command("git", "-C", afterDir, "rev-parse", "--verify", "HEAD").Output(); err != nil || strings.TrimSpace(string(head)) == "" {
			t.Errorf("%s: HEAD invalid after self-injected clone: %v %s", name, err, head)
		}
		if got, _ := exec.Command("git", "-C", afterDir, "config", "--get", "remote.origin.url").Output(); strings.TrimSpace(string(got)) != origin {
			t.Errorf("%s: origin=%q want %q", name, strings.TrimSpace(string(got)), origin)
		}
		if got, _ := exec.Command("git", "-C", afterDir, "config", "--get", "remote.origin.pushurl").Output(); strings.TrimSpace(string(got)) != push {
			t.Errorf("%s: pushurl=%q want %q", name, strings.TrimSpace(string(got)), push)
		}
	}
	t.Logf("fixture landing rate: before %d/%d after %d/%d", beforeOK, len(names), afterOK, len(names))
	if beforeOK != 0 || afterOK != len(names) {
		t.Fatalf("fixture landing rate before=%d/%d after=%d/%d, want 0/%d -> %d/%d",
			beforeOK, len(names), afterOK, len(names), len(names), len(names), len(names))
	}
}

// The script precheck only surfaces injection_state; it never terminally
// fails a clone for missing helper/token (checkout runs before credential
// issuance, so token absence is the common case, and public/existing-channel
// clones must still land). Classification happens Go-side on failure.
func TestCheckoutCloneInjectionStateEvidence(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	const brokerURL = "https://broker.smoke.test/v1/cred"
	prefix, ok := credtools.BrokerRemotePrefix(brokerURL)
	if !ok {
		t.Fatal("prefix")
	}
	repo := "stickland1101/bridge.git"
	origin := "https://github.com/" + repo
	push := brokerURL + credtools.BrokerGitEntryPath + repo
	brokerEnv, _ := checkoutCloneEnvFor(repo, prefix, brokerURL, false)
	emptyBin := filepath.Join(root, "emptybin")
	if err := os.MkdirAll(emptyBin, 0o755); err != nil {
		t.Fatal(err)
	}
	noHelperPath := emptyBin + ":/usr/bin:/bin"

	// All clone attempts below fail at the dead proxy; what matters is the
	// injection_state line and the absence of a precheck terminal marker.
	assertState := func(t *testing.T, out string, want ...string) {
		t.Helper()
		if strings.Contains(out, "clone_error=cred_injection_missing") {
			t.Fatalf("precheck must not terminally fail: %s", out)
		}
		for _, w := range want {
			if !strings.Contains(out, w) {
				t.Fatalf("output missing %q: %s", w, out)
			}
		}
	}

	t.Run("helper missing surfaced not terminal", func(t *testing.T) {
		_, out := runCloneScript(t, home, noHelperPath,
			[]string{"BRIDGE_CRED_TOKEN=fake-token"}, brokerEnv,
			filepath.Join(root, "w-helper"), origin, push)
		assertState(t, out, "injection_state=", "helper=missing", "token=present")
	})

	t.Run("token empty surfaced not terminal", func(t *testing.T) {
		bin := filepath.Join(root, "bin-helper")
		fakeBin(t, bin, "cred-git-helper", "exit 0")
		_, out := runCloneScript(t, home, bin+":/usr/bin:/bin",
			nil, brokerEnv, filepath.Join(root, "w-token"), origin, push)
		assertState(t, out, "injection_state=", "helper=present", "token=empty")
	})

	t.Run("direct token empty surfaced", func(t *testing.T) {
		bin := filepath.Join(root, "bin-helper")
		directEnv, _ := checkoutCloneEnvFor(repo, "", brokerURL, true)
		_, out := runCloneScript(t, home, bin+":/usr/bin:/bin",
			nil, directEnv, filepath.Join(root, "w-direct-token"), origin, push)
		assertState(t, out, "injection_state=", "helper=present", "token=empty")
	})

	t.Run("askpass form surfaced", func(t *testing.T) {
		_, out := runCloneScript(t, home, noHelperPath,
			[]string{"GIT_ASKPASS=/bin/true"}, brokerEnv,
			filepath.Join(root, "w-askpass"), origin, push)
		assertState(t, out, "injection_state=", "askpass=present")
	})

	t.Run("legacy helper form surfaced", func(t *testing.T) {
		gitConfig := filepath.Join(root, "legacy-gitconfig")
		if err := os.WriteFile(gitConfig, []byte("[credential]\n\thelper = store\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		_, out := runCloneScript(t, home, noHelperPath,
			[]string{"GIT_CONFIG_GLOBAL=" + gitConfig}, brokerEnv,
			filepath.Join(root, "w-legacy"), origin, push)
		assertState(t, out, "injection_state=", "legacy_helper=present")
	})

	t.Run("bridge fallback surfaced", func(t *testing.T) {
		bin := filepath.Join(root, "bin-bridge")
		fakeBin(t, bin, "bridge", "exit 0")
		_, out := runCloneScript(t, home, bin+":/usr/bin:/bin",
			[]string{"BRIDGE_CRED_TOKEN=fake-token"}, brokerEnv,
			filepath.Join(root, "w-bridge"), origin, push)
		assertState(t, out, "injection_state=", "helper=bridge")
	})

	t.Run("ready checkout needs no injection", func(t *testing.T) {
		dir := filepath.Join(root, "w-ready")
		if out, err := exec.Command("git", "init", "-q", "-b", "main", dir).CombinedOutput(); err != nil {
			t.Fatalf("init: %v %s", err, out)
		}
		if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("x\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		for _, args := range [][]string{
			{"-C", dir, "add", "."},
			{"-C", dir, "-c", "user.email=smoke@example.test", "-c", "user.name=smoke", "commit", "-qm", "init"},
		} {
			if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
				t.Fatalf("git %v: %v %s", args, err, out)
			}
		}
		code, out := runCloneScript(t, home, noHelperPath, nil, brokerEnv, dir, origin, push)
		if code != 0 || !strings.Contains(out, "already=1") {
			t.Fatalf("ready checkout rc=%d out=%s want already=1", code, out)
		}
	})
}

func TestClassifyCheckoutCloneFailure(t *testing.T) {
	const stateBad = "injection_state=helper=missing token=empty askpass=empty legacy_helper=absent\n"
	const stateTokenEmpty = "injection_state=helper=present token=empty askpass=empty legacy_helper=absent\n"
	const stateOK = "injection_state=helper=present token=present askpass=empty legacy_helper=absent\n"
	const stateAskpass = "injection_state=helper=missing token=empty askpass=present legacy_helper=absent\n"
	for _, tc := range []struct {
		name string
		code int
		out  string
		want string
	}{
		{"auth plus missing injection", 128, stateBad + "clone_err=fatal: could not read Username for 'https://github.com': terminal prompts disabled\n", "cred_injection_missing"},
		{"403 plus empty token", 128, stateTokenEmpty + "clone_err=fatal: unable to access 'https://broker.test/x': The requested URL returned error: 403\n", "cred_injection_missing"},
		{"helper cannot run", 128, stateBad + "clone_err=error: cannot run cred-git-helper: No such file or directory\n", "cred_injection_missing"},
		{"generic plus missing injection", 128, stateBad + "clone_rc=128\n", "cred_injection_missing"},
		{"auth 403 injection ok", 128, stateOK + "clone_err=fatal: unable to access 'https://broker.test/x': The requested URL returned error: 403\n", "cred_auth_failed"},
		{"auth failed no state", 128, "clone_err=remote: Authentication failed for 'https://github.com/a/b.git/'\n", "cred_auth_failed"},
		{"auth username askpass form", 128, stateAskpass + "clone_err=fatal: could not read Username for 'https://github.com': terminal prompts disabled\n", "cred_auth_failed"},
		{"repo not found", 128, stateOK + "clone_err=remote: Repository not found.\nclone_err=fatal: repository 'https://github.com/a/b.git/' not found\n", "repo_not_found"},
		{"repo 404", 128, stateOK + "clone_err=fatal: unable to access 'https://broker.test/x': The requested URL returned error: 404\n", "repo_not_found"},
		{"dns despite empty token", 128, stateTokenEmpty + "clone_err=fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com\n", "network_unreachable"},
		{"connect refused", 128, stateOK + "clone_err=fatal: unable to access 'https://broker.test/x': Failed to connect to broker.test port 443: Connection refused\n", "network_unreachable"},
		{"fallback dir nonempty", 3, "clone_error=dir_nonempty\n", "checkout_clone_failed"},
		{"fallback empty", 128, "", "checkout_clone_failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := classifyCheckoutCloneFailure(tc.code, tc.out); got != tc.want {
				t.Fatalf("classify(%d,%q)=%q want %q", tc.code, tc.out, got, tc.want)
			}
		})
	}
}

// useCheckoutCloneFilePrefix points the self-injected insteadOf prefix at a
// local bare-repo upstream (broker prefix translated to file://) for the
// duration of a test, replacing the old GIT_CONFIG_GLOBAL rewrite setup.
func useCheckoutCloneFilePrefix(t *testing.T, upstream string) {
	t.Helper()
	prev := checkoutCloneEnvFn
	checkoutCloneEnvFn = func(repo string) (map[string]string, string) {
		return checkoutCloneEnvFor(repo, "file://"+upstream+"/", "https://broker.smoke.test/v1/cred", false)
	}
	t.Cleanup(func() { checkoutCloneEnvFn = prev })
}

type fakeExecClient struct {
	code int
	out  string
	reqs []client.ExecReq
}

func (c *fakeExecClient) Stat(context.Context, string) (client.StatResp, error) {
	return client.StatResp{}, nil
}
func (c *fakeExecClient) GetFile(context.Context, string) ([]byte, error) {
	return nil, fmt.Errorf("%w: not used", client.ErrNotFound)
}
func (c *fakeExecClient) PutFile(context.Context, string, string, []byte, int64) error { return nil }
func (c *fakeExecClient) PushDirStream(context.Context, string, string, int64) (int64, error) {
	return 0, nil
}
func (c *fakeExecClient) Exec(_ context.Context, req client.ExecReq, onEvent func(client.Event)) (int, error) {
	c.reqs = append(c.reqs, req)
	if onEvent != nil && c.out != "" {
		onEvent(client.Event{T: "out", D: base64.StdEncoding.EncodeToString([]byte(c.out))})
	}
	return c.code, nil
}

func checkoutDecisionRunner(t *testing.T) (*acpRunner, *strings.Builder, string) {
	t.Helper()
	logs := &strings.Builder{}
	decisionPath := filepath.Join(t.TempDir(), "dispatch-decision.log")
	r := &acpRunner{
		cfg:      &acpConfig{trace: "t-c9"},
		logf:     func(format string, args ...any) { fmt.Fprintf(logs, format+"\n", args...) },
		decision: &dispatchDecisionLog{path: decisionPath, trace: "t-c9"},
	}
	return r, logs, decisionPath
}

func TestRepairCheckoutCredDispatchNilReason(t *testing.T) {
	r, logs, decisionPath := checkoutDecisionRunner(t)
	fc := &fakeExecClient{code: 0, out: "clone_ok=1\n"}
	if r.repairCheckoutByClone(context.Background(), fc, workspaceSyncSource{Remote: "/work/bridge"}) {
		t.Fatal("credDispatch=nil must skip repair")
	}
	if len(fc.reqs) != 0 {
		t.Fatalf("credDispatch=nil must not Exec, got %d calls", len(fc.reqs))
	}
	if !strings.Contains(logs.String(), "reason=cred-dispatch-disabled") {
		t.Fatalf("log missing reason=cred-dispatch-disabled: %s", logs.String())
	}
	if strings.Contains(logs.String(), "repo-unresolved") {
		t.Fatalf("credDispatch=nil must not be reported as repo-unresolved: %s", logs.String())
	}
	b, err := os.ReadFile(decisionPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "error_code=cred_dispatch_disabled") ||
		!strings.Contains(string(b), "reason=cred-dispatch-disabled") {
		t.Fatalf("decision evidence row missing cred-dispatch-disabled: %s", b)
	}

	// Repo genuinely unresolved (dispatch present, no binding) keeps its own
	// reason, distinct from cred-dispatch-disabled.
	r2, logs2, _ := checkoutDecisionRunner(t)
	r2.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{}}
	if r2.repairCheckoutByClone(context.Background(), fc, workspaceSyncSource{Remote: "/work/bridge"}) {
		t.Fatal("unresolved repo must skip repair")
	}
	if !strings.Contains(logs2.String(), "reason=repo-unresolved") ||
		strings.Contains(logs2.String(), "cred-dispatch-disabled") {
		t.Fatalf("repo-unresolved reason conflated: %s", logs2.String())
	}
}

func TestRepairCheckoutFailureClassifiedAndSelfInjected(t *testing.T) {
	t.Setenv(credtools.EnvCredURL, "https://broker.smoke.test/v1/cred")
	t.Setenv(credtools.EnvDirectFetch, "")
	r, logs, decisionPath := checkoutDecisionRunner(t)
	r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{
		FolderRepos: map[string]string{"/work/bridge": "stickland1101/bridge.git"},
	}}
	fc := &fakeExecClient{code: 128, out: "injection_state=helper=present token=present askpass=empty legacy_helper=absent\nclone_rc=128\nclone_err=fatal: unable to access 'https://broker.smoke.test/x': The requested URL returned error: 403\n"}
	if r.repairCheckoutByClone(context.Background(), fc, workspaceSyncSource{Remote: "/work/bridge"}) {
		t.Fatal("failed clone must return false")
	}
	if len(fc.reqs) != 1 {
		t.Fatalf("Exec calls=%d", len(fc.reqs))
	}
	foundInsteadOf := false
	for _, p := range envGitConfigPairs(t, fc.reqs[0].Env) {
		if strings.HasSuffix(p[0], ".insteadOf") {
			foundInsteadOf = true
		}
	}
	if !foundInsteadOf {
		t.Fatalf("repair Exec env lacks self-injected insteadOf: %v", fc.reqs[0].Env)
	}
	if _, ok := fc.reqs[0].Env[credtools.EnvCredToken]; ok {
		t.Fatal("repair Exec env carries token key")
	}
	if !strings.Contains(logs.String(), "class=cred_auth_failed") {
		t.Fatalf("log missing class=cred_auth_failed: %s", logs.String())
	}
	b, err := os.ReadFile(decisionPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "error_code=cred_auth_failed") ||
		!strings.Contains(string(b), "mode=broker") ||
		!strings.Contains(string(b), "injection=env") {
		t.Fatalf("decision evidence missing class/mode/injection: %s", b)
	}
}
