//go:build linux

package main

// REGRESSION (2026-12-16 relay rebuild user incident):
// A bridge-relay rebuild ran with the image default uid 10001, could not read the
// host-mounted 0700 executors policy directory, and the entrypoint silently fell
// back to single-backend mode. These tests exercise startup under Linux
// permissions; relay_rebuild_deploy_static_test.go checks the rebuild defaults.

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

const (
	relayTestToken         = "0123456789abcdefghijklmnopqrstuv"
	relayTestPolicyContent = `{"version":2,"name":"colab","listen":{"backend":19002,"relay":18881}}`
	// relayTestImageUID is the uid the entrypoint tests drop to when run as
	// root (the legacy relay image user).
	relayTestImageUID = 10001
	relayTestImageGID = 10001
)

func relayImageCredential() *syscall.Credential {
	return &syscall.Credential{Uid: relayTestImageUID, Gid: relayTestImageGID}
}

// relayPathAccessibleAsImageUser reports whether uid 10001 (the relay image
// user) can traverse path. It executes a real child with that uid so ACLs and
// mount options are honored, not just mode bits.
func relayPathAccessibleAsImageUser(path string) bool {
	cmd := exec.Command("sh", "-c", `test -x "$1"`, "sh", path)
	cmd.Dir = "/"
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: relayImageCredential()}
	return cmd.Run() == nil
}

// relayPolicyReadableByEffectiveUser reports whether the same uid that runs the
// entrypoint script can read the policy directory and its JSON files. The
// fixture check below uses this precondition so a mode that only blocks root
// (root still reads chmod 000) cannot silently turn a fail-loud test into a
// no-op; when root runs the tests the probe drops to the image uid just like
// runRelayScript does.
func relayPolicyReadableByEffectiveUser(policyDir string) bool {
	probe := `set -eu
dir=$1
[ -d "$dir" ] || exit 1
[ -r "$dir" ] && [ -x "$dir" ] || exit 1
ls -A "$dir" >/dev/null 2>&1 || exit 1
for f in "$dir"/*.json; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  case "${f##*/}" in *.bak*) continue ;; esac
  [ ! -d "$f" ] || continue
  [ -f "$f" ] || exit 1
  [ -r "$f" ] || exit 1
done
exit 0
`
	cmd := exec.Command("sh", "-c", probe, "sh", policyDir)
	cmd.Dir = "/"
	cmd.Env = []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}
	if os.Geteuid() == 0 {
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: relayImageCredential()}
	}
	return cmd.Run() == nil
}

// relayCanDropToImageUser reports whether this process can actually switch to
// the relay image uid. Root in a restricted container may lack CAP_SETUID or
// CAP_SETGID; then chmod 000 fixtures stay readable and permission tests must
// skip rather than assert a premise that root bypasses.
func relayCanDropToImageUser() bool {
	if os.Geteuid() != 0 {
		return false
	}
	cmd := exec.Command("sh", "-c", "exit 0")
	cmd.Dir = "/"
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: relayImageCredential()}
	return cmd.Run() == nil
}

// relayTestTempDir returns a temp root that uid 10001 can traverse when root
// runs permission tests. TMPDIR may itself be a private session directory
// (0700), which would make the entrypoint unreadable for the dropped uid and
// fail the tests for the wrong reason; fall back to /tmp or /var/tmp in that
// case. When no fallback is traversable, keep the base and let the permission
// tests skip; tests that stay root can still use it. Unlike t.TempDir, this
// creates only one directory below the base.
func relayTestTempDir(t *testing.T) string {
	t.Helper()
	base := os.TempDir()
	if os.Geteuid() == 0 && relayCanDropToImageUser() && !relayPathAccessibleAsImageUser(base) {
		usable := ""
		for _, candidate := range []string{"/tmp", "/var/tmp"} {
			if relayPathAccessibleAsImageUser(candidate) {
				usable = candidate
				break
			}
		}
		if usable == "" {
			t.Logf("no temp base traversable by uid %d (TMPDIR=%s, fallbacks=/tmp,/var/tmp); continuing as root", relayTestImageUID, base)
		} else {
			t.Logf("TMPDIR %s is not traversable by uid %d; using %s", base, relayTestImageUID, usable)
			base = usable
		}
	}
	dir, err := os.MkdirTemp(base, "relaytest-")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		_ = os.RemoveAll(dir)
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func TestRelayDeployScriptsSyntax(t *testing.T) {
	for _, tc := range []struct {
		shell string
		path  string
	}{
		{"sh", relayEntrypointPath},
		{"sh", relayHealthcheckPath},
		{"bash", relayControlComposeSh},
		{"bash", relayControlDockerSh},
	} {
		cmd := exec.Command(tc.shell, "-n", tc.path)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s -n %s: %v\n%s", tc.shell, tc.path, err, out)
		}
	}
}

// relayWriteFile writes data and then explicitly chmods to perm. WriteFile's
// mode is masked by umask (e.g. umask 0007 turns 0755 into 0750 and 0644 into
// 0640), which leaves fixtures owned by root unreadable/unexecutable after the
// entrypoint drops to uid 10001; an explicit Chmod is not umask-masked.
func relayWriteFile(t *testing.T, path string, data []byte, perm os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, data, perm); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, perm); err != nil {
		t.Fatal(err)
	}
}

// relayMkdirAll is MkdirAll plus an explicit chmod of every directory it
// creates (and of path itself), for the same umask reason as relayWriteFile:
// chmodding only the leaf would leave umask-masked parents untraversable by
// uid 10001. Pre-existing ancestors are left untouched.
func relayMkdirAll(t *testing.T, path string, perm os.FileMode) {
	t.Helper()
	var missing []string
	for dir := path; ; dir = filepath.Dir(dir) {
		if _, err := os.Stat(dir); err == nil {
			break
		}
		missing = append(missing, dir)
		if parent := filepath.Dir(dir); parent == dir {
			break
		}
	}
	if err := os.MkdirAll(path, perm); err != nil {
		t.Fatal(err)
	}
	if len(missing) == 0 {
		missing = []string{path}
	}
	for _, dir := range missing {
		if err := os.Chmod(dir, perm); err != nil {
			t.Fatal(err)
		}
	}
}

// relayTestEnv builds an entrypoint environment with a fake bridge that records
// argv, plus a copy of the entrypoint script in a traversable temp dir.
func relayTestEnv(t *testing.T, root string) (script, fakeBin, argvFile string, baseEnv []string) {
	t.Helper()
	raw := readRelayDeployFile(t, relayEntrypointPath)
	script = filepath.Join(root, "entrypoint-relay.sh")
	relayWriteFile(t, script, raw, 0o755)
	record := filepath.Join(root, "record")
	if err := os.Mkdir(record, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(record, 0o777); err != nil {
		t.Fatal(err)
	}
	argvFile = filepath.Join(record, "argv.txt")
	fakeBin = filepath.Join(root, "fake-bridge")
	fake := "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$RELAY_TEST_ARGV\"\n"
	relayWriteFile(t, fakeBin, []byte(fake), 0o755)
	home := filepath.Join(root, "home")
	relayMkdirAll(t, home, 0o755)
	baseEnv = []string{
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"HOME=" + home,
		"BRIDGE_BIN=" + fakeBin,
		"RELAY_TEST_ARGV=" + argvFile,
	}
	return script, fakeBin, argvFile, baseEnv
}

func runRelayScript(t *testing.T, script string, env []string, asImageUser bool) (string, error) {
	t.Helper()
	cmd := exec.Command("sh", script)
	cmd.Env = env
	if asImageUser && os.Geteuid() == 0 {
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: relayImageCredential()}
	}
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func requireRelayArgPair(t *testing.T, argv []string, flag, want string) {
	t.Helper()
	for i := 0; i+1 < len(argv); i++ {
		if argv[i] == flag && argv[i+1] == want {
			return
		}
	}
	t.Fatalf("fake bridge argv missing %s %s: %v", flag, want, argv)
}

func TestRelayEntrypointFailsLoudWhenPolicyDirUnreadable(t *testing.T) {
	// The fixture is always chmod 000. Root drops to the legacy image uid, so
	// root's ability to read chmod 000 cannot mask the fixture; non-root runs as
	// its own uid and mode 000 blocks it directly.
	if os.Geteuid() == 0 && !relayCanDropToImageUser() {
		t.Skipf("cannot switch to uid %d (missing setuid/setgid capability); root reads chmod 000 fixtures", relayTestImageUID)
	}
	for _, tc := range []struct {
		name string
		make func(root string) string
	}{
		{
			name: "dir-permission",
			make: func(root string) string {
				dir := filepath.Join(root, "executors")
				relayMkdirAll(t, dir, 0o755)
				relayWriteFile(t, filepath.Join(dir, "colab.json"), []byte(relayTestPolicyContent), 0o644)
				if err := os.Chmod(dir, 0o000); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
				return dir
			},
		},
		{
			name: "default-file-permission-after-relay-match",
			make: func(root string) string {
				dir := filepath.Join(root, "home", ".config", "bridge", "executors")
				relayMkdirAll(t, dir, 0o755)
				relayWriteFile(t, filepath.Join(dir, "colab.json"), []byte(relayTestPolicyContent), 0o644)
				file := filepath.Join(dir, "z-last.json")
				relayWriteFile(t, file, []byte(relayTestPolicyContent), 0o644)
				if err := os.Chmod(file, 0o000); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(file, 0o644) })
				return dir
			},
		},
		{
			name: "default-parent-permission",
			make: func(root string) string {
				parent := filepath.Join(root, "home", ".config", "bridge")
				dir := filepath.Join(parent, "executors")
				relayMkdirAll(t, dir, 0o755)
				relayWriteFile(t, filepath.Join(dir, "colab.json"), []byte(relayTestPolicyContent), 0o644)
				if err := os.Chmod(parent, 0o000); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(parent, 0o755) })
				return dir
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := relayTestTempDir(t)
			if os.Geteuid() == 0 && !relayPathAccessibleAsImageUser(root) {
				t.Skipf("temp root %s is not traversable by uid %d; cannot run entrypoint as image user", root, relayTestImageUID)
			}
			if err := os.Chmod(root, 0o755); err != nil {
				t.Fatal(err)
			}
			script, _, argvFile, env := relayTestEnv(t, root)
			policyDir := tc.make(root)
			if relayPolicyReadableByEffectiveUser(policyDir) {
				t.Fatalf("policy fixture %s is still readable by the effective test uid; unreadable premise not established", policyDir)
			}
			env = append(env, "RELAY_TOKEN="+relayTestToken, "RELAY_LISTEN=:0")
			if !strings.HasPrefix(tc.name, "default-") {
				env = append(env, "RELAY_POLICY_DIR="+policyDir)
			}
			out, err := runRelayScript(t, script, env, true)
			if err == nil {
				t.Fatalf("entrypoint exited 0 for unreadable policy dir (%s); silently degraded:\n%s", tc.name, out)
			}
			if !strings.Contains(out, "拒绝静默降级") || !strings.Contains(out, "uid=") ||
				!strings.Contains(out, policyDir) {
				t.Errorf("error should explain permission/fail-loud reason, got:\n%s", out)
			}
			if _, statErr := os.Stat(argvFile); statErr == nil {
				raw, _ := os.ReadFile(argvFile)
				t.Errorf("fake bridge was invoked despite unreadable policy dir; argv:\n%s", raw)
			}
			if tc.name != "default-file-permission-after-relay-match" {
				health := filepath.Join(root, "healthcheck")
				relayWriteFile(t, health, readRelayDeployFile(t, relayHealthcheckPath), 0o755)
				out, err := runRelayScript(t, health, env, true)
				if err == nil || !strings.Contains(out, "relay healthcheck: ERROR:") || !strings.Contains(out, policyDir) {
					t.Errorf("healthcheck must reject inaccessible policies before probing ports: %v\n%s", err, out)
				}
			}
		})
	}
}

func TestRelayEntrypointFailsLoudWhenExplicitPolicyDirMissing(t *testing.T) {
	root := relayTestTempDir(t)
	script, _, argvFile, env := relayTestEnv(t, root)
	missing := filepath.Join(root, "does-not-exist")
	env = append(env, "RELAY_POLICY_DIR="+missing, "RELAY_TOKEN="+relayTestToken)
	out, err := runRelayScript(t, script, env, false)
	if err == nil {
		t.Fatalf("entrypoint exited 0 for explicitly configured missing policy dir:\n%s", out)
	}
	if !strings.Contains(out, "拒绝静默降级") || !strings.Contains(out, missing) {
		t.Errorf("error should name missing policy dir and fail-loud reason:\n%s", out)
	}
	if _, statErr := os.Stat(argvFile); statErr == nil {
		t.Error("fake bridge was invoked despite explicitly missing policy dir")
	}
}

func TestRelayEntrypointReadableMergedPolicyStartsAll(t *testing.T) {
	root := relayTestTempDir(t)
	script, _, argvFile, env := relayTestEnv(t, root)
	// Keep exercising auto-detection for callers that don't set RELAY_POLICY_DIR.
	policyDir := filepath.Join(root, "home", ".config", "bridge", "executors")
	relayMkdirAll(t, policyDir, 0o755)
	relayWriteFile(t, filepath.Join(policyDir, "colab.json"), []byte(relayTestPolicyContent), 0o644)
	env = append(env,
		"RELAY_CONTROL="+filepath.Join(root, "relay-control.json"),
		"RELAY_STATUS="+filepath.Join(root, "relay-status.json"),
	)
	out, err := runRelayScript(t, script, env, false)
	if err != nil {
		t.Fatalf("entrypoint failed for readable merged policy dir: %v\n%s", err, out)
	}
	raw, err := os.ReadFile(argvFile)
	if err != nil {
		t.Fatalf("fake bridge was not invoked: %v\n%s", err, out)
	}
	argv := strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
	if len(argv) < 2 || argv[0] != "executor" || argv[1] != "relay" {
		t.Fatalf("merged entrypoint should exec 'executor relay ...', got %v", argv)
	}
	if !relayHasExact(argv, "-all") {
		t.Fatalf("merged entrypoint missing -all: %v", argv)
	}
	requireRelayArgPair(t, argv, "-dir", policyDir)
}

func TestRelayEntrypointExplicitPolicyDirDoesNotFallBackWithoutRelayMatch(t *testing.T) {
	root := relayTestTempDir(t)
	script, _, _, env := relayTestEnv(t, root)
	policyDir := filepath.Join(root, "executors")
	relayMkdirAll(t, policyDir, 0o755)
	// Model the executor loader rejecting an empty directory. Even with a usable
	// standalone token the entrypoint must never retry as `bridge relay`.
	fakeBin := filepath.Join(root, "fake-bridge")
	fake := `#!/bin/sh
if [ "$1 $2 $3" = 'executor relay -all' ]; then
  echo 'no executor policies' >&2
  exit 3
fi
exit 0
`
	relayWriteFile(t, fakeBin, []byte(fake), 0o755)
	env = append(env, "RELAY_POLICY_DIR="+policyDir, "RELAY_TOKEN="+relayTestToken)
	out, err := runRelayScript(t, script, env, false)
	if exitErr, ok := err.(*exec.ExitError); !ok || exitErr.ExitCode() != 3 || !strings.Contains(out, "no executor policies") {
		t.Fatalf("expected merged loader failure, no standalone retry: %v\n%s", err, out)
	}
}

func TestRelayEntrypointMissingDefaultPolicyDirAllowsStandalone(t *testing.T) {
	root := relayTestTempDir(t)
	script, _, argvFile, env := relayTestEnv(t, root)
	// HOME has no .config/bridge/executors, and RELAY_POLICY_DIR is unset:
	// this is the documented standalone single-backend deployment.
	relayMkdirAll(t, filepath.Join(root, "home"), 0o755)
	env = append(env, "RELAY_TOKEN="+relayTestToken, "RELAY_LISTEN=:8780")
	out, err := runRelayScript(t, script, env, false)
	if err != nil {
		t.Fatalf("standalone entrypoint failed when default policy dir is absent: %v\n%s", err, out)
	}
	raw, err := os.ReadFile(argvFile)
	if err != nil {
		t.Fatalf("fake bridge was not invoked: %v\n%s", err, out)
	}
	argv := strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
	if len(argv) == 0 || argv[0] != "relay" {
		t.Fatalf("standalone entrypoint should exec 'relay ...', got %v", argv)
	}
	requireRelayArgPair(t, argv, "-listen", ":8780")
	requireRelayArgPair(t, argv, "-token-env", "RELAY_TOKEN")
	requireRelayArgPair(t, argv, "-backend", "agent=:19001")
}

func relayHasExact(argv []string, want string) bool {
	for _, a := range argv {
		if a == want {
			return true
		}
	}
	return false
}
