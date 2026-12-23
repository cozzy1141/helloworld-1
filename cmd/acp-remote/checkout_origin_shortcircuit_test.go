package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// fakeBrokerGit records every unauthenticated probe the checkout origin
// script makes. It always answers 401 + Basic challenge, exactly like the
// broker does for a request without a capability token, so a request count
// is a direct proxy for the token-missing deny events the broker logs.
type fakeBrokerGit struct {
	mu    sync.Mutex
	reqs  int
	auths []string
}

func (f *fakeBrokerGit) handler(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.reqs++
	f.auths = append(f.auths, r.Header.Get("Authorization"))
	f.mu.Unlock()
	w.Header().Set("WWW-Authenticate", `Basic realm="bridge"`)
	w.WriteHeader(http.StatusUnauthorized)
}

func (f *fakeBrokerGit) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.reqs
}

func (f *fakeBrokerGit) sawAuth() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, a := range f.auths {
		if strings.TrimSpace(a) != "" {
			return true
		}
	}
	return false
}

// originProbeFixture prepares a real git checkout whose origin is the fake
// broker, plus a cred-git-helper shim that behaves like the real one: it only
// emits a credential when BRIDGE_CRED_TOKEN is present in its environment.
func originProbeFixture(t *testing.T, brokerURL string) (dir, binDir, home string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	dir, home, binDir = t.TempDir(), t.TempDir(), t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + home, "GIT_CONFIG_NOSYSTEM=1"}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	run("init", "-q")
	run("remote", "add", "origin", brokerURL+"/v1/git/git/github/acme/bridge.git")

	shim := "#!/bin/sh\n" +
		"case \"$1\" in get) ;; *) exit 0 ;; esac\n" +
		"if [ -n \"${BRIDGE_CRED_TOKEN:-}\" ]; then\n" +
		"  echo username=x-access-token\n" +
		"  echo password=${BRIDGE_CRED_TOKEN}\n" +
		"fi\n" +
		"exit 0\n"
	if err := os.WriteFile(filepath.Join(binDir, "cred-git-helper"), []byte(shim), 0o755); err != nil {
		t.Fatal(err)
	}
	gitconfig := "[credential]\n\thelper = !cred-git-helper\n"
	if err := os.WriteFile(filepath.Join(home, ".gitconfig"), []byte(gitconfig), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir, binDir, home
}

func runOriginProbeScript(t *testing.T, dir, binDir, home string, token string) string {
	t.Helper()
	env := []string{
		"PATH=" + binDir + ":" + os.Getenv("PATH"),
		"HOME=" + home,
		"GIT_TERMINAL_PROMPT=0",
		"GIT_CONFIG_NOSYSTEM=1",
		"TMPDIR=" + t.TempDir(),
	}
	if token != "" {
		env = append(env, "BRIDGE_CRED_TOKEN="+token)
	}
	cmd := exec.Command("/bin/sh", "-c", checkoutOriginReachableScript, "sh", dir)
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("origin probe script: %v\n%s", err, out)
	}
	return string(out)
}

// Fail-first fixture for the token-missing flood: a pre-capability checkout
// probe with the capability helper installed but no BRIDGE_CRED_TOKEN must not
// contact the broker at all. Before the short-circuit this made one
// unauthenticated info/refs request (one token-missing deny event).
func TestCheckoutOriginProbeShortCircuitsWithoutCredential(t *testing.T) {
	fb := &fakeBrokerGit{}
	srv := httptest.NewServer(http.HandlerFunc(fb.handler))
	defer srv.Close()
	dir, binDir, home := originProbeFixture(t, srv.URL)
	out := runOriginProbeScript(t, dir, binDir, home, "")
	if got := fb.count(); got != 0 {
		t.Fatalf("无 token 的 checkout 探测打了 broker %d 次（token-missing 来源）：\n%s", got, out)
	}
	if !strings.Contains(out, "skipped=no-credential") {
		t.Fatalf("短路证据缺失：\n%s", out)
	}
}

// The short-circuit must not disable the probe when a capability token is
// actually present: the helper then supplies it and the request carries auth.
func TestCheckoutOriginProbeStillRunsWithCredential(t *testing.T) {
	fb := &fakeBrokerGit{}
	srv := httptest.NewServer(http.HandlerFunc(fb.handler))
	defer srv.Close()
	dir, binDir, home := originProbeFixture(t, srv.URL)
	out := runOriginProbeScript(t, dir, binDir, home, "cbt_fixture_token")
	if got := fb.count(); got == 0 {
		t.Fatalf("有 token 时探测不应被短路：\n%s", out)
	}
	if !fb.sawAuth() {
		t.Fatalf("有 token 时请求应带 Authorization：\n%s", out)
	}
	if strings.Contains(out, "skipped=no-credential") {
		t.Fatalf("有 token 时不应短路：\n%s", out)
	}
}
