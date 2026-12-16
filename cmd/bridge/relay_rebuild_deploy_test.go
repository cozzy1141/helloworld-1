package main

// REGRESSION (2026-12-16 relay rebuild user incident):
// A bridge-relay rebuild ran with the image default uid 10001, could not read the
// host-mounted 0700 executors policy directory, and the entrypoint silently fell
// back to single-backend mode.  These tests pin:
//   - compose.relay.yml persists user "1000:1000", HOME and env_file: relay.env;
//   - compose.control.yml / run-control-docker.sh keep --user 1000:1000 and
//     run-control-compose.sh passes the control.env --env-file;
//   - the relay entrypoint exits non-zero (never falls back to single-backend)
//     when the policy directory or a policy file is unreadable;
//   - readable merged policies still start `executor relay -all`, and a truly
//     absent default policy dir still supports standalone single-backend mode.

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

const (
	relayEntrypointPath    = "../../deploy/docker/entrypoint-relay.sh"
	relayHealthcheckPath   = "../../deploy/docker/healthcheck-relay.sh"
	relayComposePath       = "../../deploy/docker/compose.relay.yml"
	relayDockerfilePath    = "../../deploy/docker/Dockerfile"
	relayControlCompose    = "../../deploy/docker/compose.control.yml"
	relayControlComposeSh  = "../../deploy/docker/run-control-compose.sh"
	relayControlDockerSh   = "../../deploy/docker/run-control-docker.sh"
	relayTestToken         = "0123456789abcdefghijklmnopqrstuv"
	relayTestPolicyContent = `{"version":2,"name":"colab","listen":{"backend":19002,"relay":18881}}`
)

func readRelayDeployFile(t *testing.T, path string) []byte {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return raw
}

func relayComposeBlock(t *testing.T, src, name string) string {
	t.Helper()
	lines := strings.Split(src, "\n")
	start := -1
	for i, line := range lines {
		if line == "  "+name+":" {
			start = i
			continue
		}
		if start >= 0 && strings.HasPrefix(line, "  ") && !strings.HasPrefix(line, "   ") &&
			strings.HasSuffix(line, ":") {
			return strings.Join(lines[start:i], "\n")
		}
	}
	if start < 0 {
		t.Fatalf("compose service %q not found", name)
	}
	return strings.Join(lines[start:], "\n")
}

// relayTestTempDir 必须位于所有 uid 都可遍历的路径下（t.TempDir 在 /tmp/.pi/...
// 下，祖先 0700 会让 nobody 连测试脚本都打不开），并限制在任务临时目录内。
func relayTestTempDir(t *testing.T) string {
	t.Helper()
	base := "/tmp/lane-relayuser0900"
	if err := os.MkdirAll(base, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", base, err)
	}
	if err := os.Chmod(base, 0o755); err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp(base, "relaytest-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(dir, 0o755)
		_ = os.RemoveAll(dir)
	})
	return dir
}

func TestRelayDeployPinsUserAndEnvFile(t *testing.T) {
	relayCompose := string(readRelayDeployFile(t, relayComposePath))
	block := relayComposeBlock(t, relayCompose, "relay")
	for _, want := range []string{
		`user: "1000:1000"`,
		"env_file:",
		"- relay.env",
		"HOME: /home/bridge",
	} {
		if !strings.Contains(block, want) {
			t.Errorf("compose.relay.yml relay service missing %q (rebuild without --user would run as uid 10001)", want)
		}
	}

	controlCompose := string(readRelayDeployFile(t, relayControlCompose))
	controlRelay := relayComposeBlock(t, controlCompose, "relay")
	for _, want := range []string{
		`user: "1000:1000"`,
		"executor relay -all",
		"-dir /home/bridge/.config/bridge/executors",
	} {
		if !strings.Contains(controlRelay, want) {
			t.Errorf("compose.control.yml relay service missing %q", want)
		}
	}

	controlComposeSh := string(readRelayDeployFile(t, relayControlComposeSh))
	for _, want := range []string{
		"deploy/docker/control.env",
		"--env-file",
		"deploy/docker/compose.control.yml",
	} {
		if !strings.Contains(controlComposeSh, want) {
			t.Errorf("run-control-compose.sh missing %q (compose env-file must be persisted)", want)
		}
	}

	controlDockerSh := string(readRelayDeployFile(t, relayControlDockerSh))
	if !strings.Contains(controlDockerSh, "--user 1000:1000") {
		t.Error("run-control-docker.sh must keep --user 1000:1000")
	}

	dockerfile := string(readRelayDeployFile(t, relayDockerfilePath))
	relayStage := relayDockerStage(t, dockerfile)
	for _, want := range []string{
		"USER 1000:1000",
		"ENV HOME=/home/bridge",
		"adduser -D -u 1000",
		"chown -R collin:collin /home/bridge",
	} {
		if !strings.Contains(relayStage, want) {
			t.Errorf("Dockerfile relay stage missing %q (image default would regress to uid 10001)", want)
		}
	}
}

func relayDockerStage(t *testing.T, dockerfile string) string {
	t.Helper()
	start := strings.Index(dockerfile, "FROM alpine:3.22 AS relay")
	if start < 0 {
		t.Fatal("Dockerfile relay stage not found")
	}
	rest := dockerfile[start:]
	next := strings.Index(rest, "\nFROM ")
	if next < 0 {
		return rest
	}
	return rest[:next]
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

// relayTestEnv builds an entrypoint environment with a fake bridge that records
// argv, plus a copy of the entrypoint script in a traversable temp dir.
func relayTestEnv(t *testing.T, root string) (script, fakeBin, argvFile string, baseEnv []string) {
	t.Helper()
	raw := readRelayDeployFile(t, relayEntrypointPath)
	script = filepath.Join(root, "entrypoint-relay.sh")
	if err := os.WriteFile(script, raw, 0o755); err != nil {
		t.Fatal(err)
	}
	argvFile = filepath.Join(root, "argv.txt")
	fakeBin = filepath.Join(root, "fake-bridge")
	fake := "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$RELAY_TEST_ARGV\"\n"
	if err := os.WriteFile(fakeBin, []byte(fake), 0o755); err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	baseEnv = []string{
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"HOME=" + home,
		"BRIDGE_BIN=" + fakeBin,
		"RELAY_TEST_ARGV=" + argvFile,
	}
	return script, fakeBin, argvFile, baseEnv
}

func runRelayEntrypoint(t *testing.T, script string, env []string, asNobody bool) (string, error) {
	t.Helper()
	cmd := exec.Command("sh", script)
	cmd.Env = env
	if asNobody && os.Geteuid() == 0 {
		cmd.SysProcAttr = &syscall.SysProcAttr{
			Credential: &syscall.Credential{Uid: 65534, Gid: 65534},
		}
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
	// 以 nobody 执行才能真实模拟 uid 10001 读不了宿主 0700 目录。
	for _, tc := range []struct {
		name string
		make func(root string) string
	}{
		{
			name: "dir-permission",
			make: func(root string) string {
				dir := filepath.Join(root, "executors")
				if err := os.MkdirAll(dir, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "colab.json"), []byte(relayTestPolicyContent), 0o644); err != nil {
					t.Fatal(err)
				}
				mode := os.FileMode(0o700)
				if os.Geteuid() != 0 {
					mode = 0o000
				}
				if err := os.Chmod(dir, mode); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
				return dir
			},
		},
		{
			name: "file-permission",
			make: func(root string) string {
				dir := filepath.Join(root, "executors")
				if err := os.MkdirAll(dir, 0o755); err != nil {
					t.Fatal(err)
				}
				file := filepath.Join(dir, "colab.json")
				if err := os.WriteFile(file, []byte(relayTestPolicyContent), 0o644); err != nil {
					t.Fatal(err)
				}
				mode := os.FileMode(0o600)
				if os.Geteuid() != 0 {
					mode = 0o000
				}
				if err := os.Chmod(file, mode); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(file, 0o644) })
				return dir
			},
		},
		{
			name: "parent-permission",
			make: func(root string) string {
				parent := filepath.Join(root, "secret")
				dir := filepath.Join(parent, "executors")
				if err := os.MkdirAll(dir, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "colab.json"), []byte(relayTestPolicyContent), 0o644); err != nil {
					t.Fatal(err)
				}
				mode := os.FileMode(0o700)
				if os.Geteuid() != 0 {
					mode = 0o000
				}
				if err := os.Chmod(parent, mode); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(parent, 0o755) })
				return dir
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := relayTestTempDir(t)
			if err := os.Chmod(root, 0o777); err != nil {
				t.Fatal(err)
			}
			script, _, argvFile, env := relayTestEnv(t, root)
			policyDir := tc.make(root)
			env = append(env,
				"RELAY_POLICY_DIR="+policyDir,
				"RELAY_TOKEN="+relayTestToken,
				"RELAY_LISTEN=:0",
			)
			out, err := runRelayEntrypoint(t, script, env, true)
			if err == nil {
				t.Fatalf("entrypoint exited 0 for unreadable policy dir (%s); silently degraded:\n%s", tc.name, out)
			}
			if !strings.Contains(out, "拒绝静默降级") || !strings.Contains(out, "uid=") {
				t.Errorf("error should explain permission/fail-loud reason, got:\n%s", out)
			}
			if _, statErr := os.Stat(argvFile); statErr == nil {
				raw, _ := os.ReadFile(argvFile)
				t.Errorf("fake bridge was invoked despite unreadable policy dir; argv:\n%s", raw)
			}
		})
	}
}

func TestRelayEntrypointFailsLoudWhenExplicitPolicyDirMissing(t *testing.T) {
	root := relayTestTempDir(t)
	script, _, argvFile, env := relayTestEnv(t, root)
	missing := filepath.Join(root, "does-not-exist")
	env = append(env, "RELAY_POLICY_DIR="+missing, "RELAY_TOKEN="+relayTestToken)
	out, err := runRelayEntrypoint(t, script, env, false)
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
	policyDir := filepath.Join(root, "executors")
	if err := os.MkdirAll(policyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(policyDir, "colab.json"), []byte(relayTestPolicyContent), 0o644); err != nil {
		t.Fatal(err)
	}
	env = append(env,
		"RELAY_POLICY_DIR="+policyDir,
		"RELAY_CONTROL="+filepath.Join(root, "relay-control.json"),
		"RELAY_STATUS="+filepath.Join(root, "relay-status.json"),
	)
	out, err := runRelayEntrypoint(t, script, env, false)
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

func TestRelayEntrypointMissingDefaultPolicyDirAllowsStandalone(t *testing.T) {
	root := relayTestTempDir(t)
	script, _, argvFile, env := relayTestEnv(t, root)
	// HOME has no .config/bridge/executors, and RELAY_POLICY_DIR is unset:
	// this is the documented standalone single-backend deployment.
	if err := os.MkdirAll(filepath.Join(root, "home"), 0o755); err != nil {
		t.Fatal(err)
	}
	env = append(env, "RELAY_TOKEN="+relayTestToken, "RELAY_LISTEN=:8780")
	out, err := runRelayEntrypoint(t, script, env, false)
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

func TestValidatePolicyDirStartupRejectsBadPaths(t *testing.T) {
	root := relayTestTempDir(t)
	if err := validatePolicyDirStartup(filepath.Join(root, "missing")); err == nil {
		t.Fatal("missing policy dir should fail startup validation")
	}
	file := filepath.Join(root, "not-a-dir")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := validatePolicyDirStartup(file); err == nil {
		t.Fatal("non-directory policy path should fail startup validation")
	}
	if err := validatePolicyDirStartup(root); err != nil {
		t.Fatalf("readable directory should pass startup validation: %v", err)
	}
}
