package deployagent

// deploy-agent-wire 红测 (change_kind=deploy+ui, 必需 集成/验收/回归+快照,
// deploy 免 mutation/property, ui 快照在 dash deploy_badge_test)。
// S1 happy 无 run_args 时 inspect 现有容器复制全参重建 + dash 双 env-file
// S2 boundary run_args 覆盖不复制 / 无现有容器默认参 / inspect 不可解析回退
// S3 error image:tag 票 RepoDigest 解析失败拒绝且零 run 副作用
// S4 wiring tag 票 pull->image inspect->digest-pin run 全链, 回执/state 填 digest
// S5 regression digest 票不变 (既有测) / env-file 键不被旧 env 覆盖 / HOSTNAME 不复制
// S6 behavior 徽标在 dash 侧; 本文件断言 run argv 可指认全参
// S7 lifecycle bak 保留回滚路径不变 (既有测)
// S8 presentation 无容器中性默认参不报错

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type wireRunner struct {
	calls       [][]string
	exists      map[string]bool
	inspectJSON string
	repoDigests string
}

func (f *wireRunner) Run(_ context.Context, name string, args ...string) (string, error) {
	call := append([]string{name}, args...)
	f.calls = append(f.calls, call)
	if len(args) == 0 {
		return "", nil
	}
	switch args[0] {
	case "inspect":
		if !f.exists[args[len(args)-1]] {
			return "", fmt.Errorf("no such container")
		}
		if f.inspectJSON != "" {
			return f.inspectJSON, nil
		}
		return "ok", nil
	case "image":
		return f.repoDigests, nil
	case "rename":
		delete(f.exists, args[1])
		f.exists[args[2]] = true
	case "rm":
		delete(f.exists, args[len(args)-1])
	case "run":
		for i, a := range args {
			if a == "--name" && i+1 < len(args) {
				f.exists[args[i+1]] = true
			}
		}
	}
	return "ok", nil
}

func (f *wireRunner) joined() string {
	var lines []string
	for _, c := range f.calls {
		lines = append(lines, strings.Join(c, " "))
	}
	return strings.Join(lines, "\n")
}

const wireInspectJSON = `[{
  "Name": "/bridge-dash",
  "Config": {
    "Env": ["BRIDGE_X=1", "HOSTNAME=abc123", "DASH_PASSWORD=old-secret", "PATH=/usr/bin"],
    "Entrypoint": ["/entry", "--flag"],
    "Cmd": ["serve", "--port", "8767"],
    "User": "1000:1000",
    "Healthcheck": {"Test": ["CMD", "curl", "-f", "http://127.0.0.1:8767/healthz"],
      "Interval": 30000000000, "Timeout": 5000000000, "Retries": 3, "StartPeriod": 10000000000}
  },
  "HostConfig": {
    "Binds": ["/host/data:/data:rw", "/host/cfg:/cfg:ro"],
    "PortBindings": {"8767/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8767"}]},
    "NetworkMode": "bridge-net",
    "RestartPolicy": {"Name": "unless-stopped", "MaximumRetryCount": 0},
    "Privileged": false,
    "CapAdd": ["NET_ADMIN"],
    "ExtraHosts": ["host.docker.internal:host-gateway"],
    "Dns": ["1.1.1.1"]
  },
  "Mounts": [{"Type": "bind", "Source": "/host/data", "Destination": "/data", "RW": true}]
}]`

// S1+S5: 无 run_args 复制全参; dash 双 env-file; env-file 键与 HOSTNAME 不复制。
func TestWireInspectCopyFullParams(t *testing.T) {
	dir := t.TempDir()
	dashEnv := filepath.Join(dir, "dash.env")
	if err := os.WriteFile(dashEnv, []byte("DASH_PASSWORD=new-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := &wireRunner{exists: map[string]bool{"bridge-dash": true}, inspectJSON: wireInspectJSON}
	tk := ticket("dash")
	tk.DashEnvFile = dashEnv
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || receipts[0].Status != "deployed" {
		t.Fatalf("receipts=%+v err=%v calls=\n%s", receipts, err, r.joined())
	}
	j := r.joined()
	for _, want := range []string{
		"--env-file " + dashEnv,
		"--env-file " + filepath.Join(dir, "account-node.env"),
		"-e BRIDGE_X=1",
		"-v /host/data:/data:rw",
		"-v /host/cfg:/cfg:ro",
		"-p 127.0.0.1:8767:8767/tcp",
		"--network bridge-net",
		"--user 1000:1000",
		"--entrypoint /entry",
		"--cap-add NET_ADMIN",
		"--add-host host.docker.internal:host-gateway",
		"--dns 1.1.1.1",
		"--health-cmd curl -f http://127.0.0.1:8767/healthz",
		"--health-interval 30s",
		"--health-timeout 5s",
		"--health-retries 3",
		"--health-start-period 10s",
		"ghcr.io/cozzy1141/helloworld-bridge-control@" + digestNew + " --flag serve --port 8767",
		"docker rename bridge-dash bridge-dash-bak",
	} {
		if !strings.Contains(j, want) {
			t.Fatalf("missing %q in:\n%s", want, j)
		}
	}
	for _, banned := range []string{"HOSTNAME=abc123", "DASH_PASSWORD=old-secret", "--mount"} {
		if strings.Contains(j, banned) {
			t.Fatalf("banned %q leaked in:\n%s", banned, j)
		}
	}
}

// S2: run_args 覆盖时不复制 inspect 全参, 但 dash 双 env-file 恒带。
func TestWireRunArgsOverrideSkipsCopy(t *testing.T) {
	r := &wireRunner{exists: map[string]bool{"bridge-dash": true}, inspectJSON: wireInspectJSON}
	tk := ticket("dash")
	tk.ComponentSpecs = map[string]ComponentSpec{
		"dash": {RunArgs: []string{"-p", "9999:9999"}},
	}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "deployed" {
		t.Fatalf("receipt=%+v calls=\n%s", receipts[0], r.joined())
	}
	j := r.joined()
	for _, want := range []string{"-p 9999:9999",
		"--env-file /home/collin/.config/bridge/dash.env",
		"--env-file /home/collin/.config/bridge/account-node.env"} {
		if !strings.Contains(j, want) {
			t.Fatalf("missing %q in:\n%s", want, j)
		}
	}
	for _, banned := range []string{"/host/data", "BRIDGE_X=1", "--network bridge-net"} {
		if strings.Contains(j, banned) {
			t.Fatalf("run_args override must skip copy, found %q in:\n%s", banned, j)
		}
	}
}

// S2/S8: 无现有容器 + 无 run_args -> 默认参 + 双 env-file, 不报错。
func TestWireNoContainerDefaults(t *testing.T) {
	r := &wireRunner{exists: map[string]bool{}}
	tk := ticket("dash")
	tk.DashEnvFile = ""
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "deployed" {
		t.Fatalf("receipt=%+v calls=\n%s", receipts[0], r.joined())
	}
	j := r.joined()
	for _, want := range []string{
		"docker run -d --name bridge-dash --restart unless-stopped",
		"--env-file /home/collin/.config/bridge/dash.env",
		"--env-file /home/collin/.config/bridge/account-node.env",
	} {
		if !strings.Contains(j, want) {
			t.Fatalf("missing %q in:\n%s", want, j)
		}
	}
}

// S4: image:tag 票 pull 后解析 RepoDigest 填 digest, run 仍 digest-pin。
func TestWireTagTicketResolvesRepoDigest(t *testing.T) {
	r := &wireRunner{exists: map[string]bool{"bridge-dash": true},
		repoDigests: `["ghcr.io/cozzy1141/helloworld-bridge-control@` + digestNew + `"]`}
	tk := ticket("dash")
	tk.Image = "ghcr.io/cozzy1141/helloworld-bridge-control:v20270102"
	tk.Digest = ""
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || receipts[0].Status != "deployed" {
		t.Fatalf("receipts=%+v err=%v calls=\n%s", receipts, err, r.joined())
	}
	if receipts[0].Digest != digestNew {
		t.Fatalf("receipt digest=%q want resolved %q", receipts[0].Digest, digestNew)
	}
	if got := readState(t, a).Components["dash"].Digest; got != digestNew {
		t.Fatalf("state digest=%q", got)
	}
	j := r.joined()
	for _, want := range []string{
		"docker pull ghcr.io/cozzy1141/helloworld-bridge-control:v20270102",
		"docker image inspect",
		"ghcr.io/cozzy1141/helloworld-bridge-control@" + digestNew,
	} {
		if !strings.Contains(j, want) {
			t.Fatalf("missing %q in:\n%s", want, j)
		}
	}
	if strings.Contains(j, "docker run") && strings.Contains(j, ":v20270102 --") {
		t.Fatalf("run must be digest-pinned:\n%s", j)
	}
}

// S3: tag 票 RepoDigest 无匹配 -> rejected, 零 docker run。
func TestWireTagTicketUnresolvableRejected(t *testing.T) {
	for _, digests := range []string{`[]`, `["ghcr.io/other/img@` + digestNew + `"]`, `not-json`} {
		r := &wireRunner{exists: map[string]bool{"bridge-dash": true}, repoDigests: digests}
		tk := ticket("dash")
		tk.Image = "ghcr.io/cozzy1141/helloworld-bridge-control:v20270102"
		tk.Digest = "latest"
		a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
		seedState(t, a, "dash", digestPrev)
		receipts, _ := a.RunOnce(context.Background())
		if receipts[0].Status != "rejected" {
			t.Fatalf("digests=%s receipt=%+v", digests, receipts[0])
		}
		if strings.Contains(r.joined(), "docker run") {
			t.Fatalf("rejected tag ticket must not run:\n%s", r.joined())
		}
	}
}

// 蓝步补强: inspect-copy 分支全覆盖 (mounts-only/CMD-SHELL/NONE/
// on-failure/privileged/device/memory/cpus/bridge 网络跳过/IPv6)。
func TestWireParseInspectCopyBranches(t *testing.T) {
	copied, err := parseInspectCopy(`{"Config":{"Env":["A=1"],
		"Healthcheck":{"Test":["CMD-SHELL","curl -f http://x/healthz"]}},
		"HostConfig":{"NetworkMode":"host","Privileged":true,
		"RestartPolicy":{"Name":"on-failure","MaximumRetryCount":5},
		"Memory":268435456,"NanoCpus":1500000000,
		"Devices":[{"PathOnHost":"/dev/kvm","PathInContainer":"/dev/kvm","CgroupPermissions":"rwm"}],
		"PortBindings":{"53/udp":[{"HostIp":"::1","HostPort":"5353"}],
			"80/tcp":[{"HostIp":"0.0.0.0","HostPort":"8080"}]}},
		"Mounts":[{"Type":"volume","Source":"data-vol","Destination":"/data","RW":false},
			{"Type":"tmpfs","Destination":"/run","RW":true}]}`, nil)
	if err != nil {
		t.Fatal(err)
	}
	j := strings.Join(copied.Args, " ")
	for _, want := range []string{
		"--mount type=volume,source=data-vol,destination=/data,readonly",
		"--mount type=tmpfs,destination=/run",
		"-p [::1]:5353:53/udp", "-p 8080:80/tcp",
		"--network host", "--privileged",
		"--device /dev/kvm:/dev/kvm:rwm",
		"--memory 268435456", "--cpus 1.5",
		"--health-cmd curl -f http://x/healthz",
	} {
		if !strings.Contains(j, want) {
			t.Fatalf("missing %q in %q", want, j)
		}
	}
	if copied.Restart != "on-failure:5" {
		t.Fatalf("restart=%q", copied.Restart)
	}
	none, err := parseInspectCopy(
		`[{"Config":{"Healthcheck":{"Test":["NONE"]}},
		  "HostConfig":{"NetworkMode":"bridge"}}]`, nil)
	if err != nil {
		t.Fatal(err)
	}
	j = strings.Join(none.Args, " ")
	if !strings.Contains(j, "--no-healthcheck") || strings.Contains(j, "--network") {
		t.Fatalf("NONE/bridge args=%q", j)
	}
	if _, err := parseInspectCopy(`[]`, nil); err == nil {
		t.Fatal("empty inspect array must error")
	}
	if _, err := parseInspectCopy(`{bad`, nil); err == nil {
		t.Fatal("malformed inspect must error")
	}
}

func TestWireImageRefHelpers(t *testing.T) {
	for image, want := range map[string]string{
		"ghcr.io/a/b":            "ghcr.io/a/b",
		"ghcr.io/a/b:v1":         "ghcr.io/a/b",
		"localhost:5000/a/b:v1":  "localhost:5000/a/b",
		"localhost:5000/a/b":     "localhost:5000/a/b",
		"ghcr.io/a/b@sha256:abc": "ghcr.io/a/b",
	} {
		if got := imageRepo(image); got != want {
			t.Fatalf("imageRepo(%q)=%q want %q", image, got, want)
		}
	}
	if repo, tag, ok := imageTag("localhost:5000/a/b:v2"); !ok ||
		repo != "localhost:5000/a/b" || tag != "v2" {
		t.Fatalf("imageTag registry-port=%q %q %v", repo, tag, ok)
	}
	for _, untagged := range []string{"ghcr.io/a/b", "localhost:5000/a/b",
		"ghcr.io/a/b@sha256:abc", "ghcr.io/a/b:"} {
		if _, _, ok := imageTag(untagged); ok {
			t.Fatalf("imageTag(%q) must be untagged", untagged)
		}
	}
}

func TestWireDashEnvFilesAndRedact(t *testing.T) {
	if got := dashEnvFiles(ClaimTicket{}); got[0] !=
		"/home/collin/.config/bridge/dash.env" ||
		got[1] != "/home/collin/.config/bridge/account-node.env" {
		t.Fatalf("default env files=%v", got)
	}
	got := dashEnvFiles(ClaimTicket{DashEnvFile: "/x/dash.env",
		AccountNodeEnvFile: "/y/account.env"})
	if got[0] != "/x/dash.env" || got[1] != "/y/account.env" {
		t.Fatalf("override env files=%v", got)
	}
	redacted := redactArgs([]string{"run", "-e", "TOKEN=s3cret",
		"--env", "PLAIN", "--name", "bridge-dash"})
	if strings.Contains(redacted, "s3cret") ||
		!strings.Contains(redacted, "TOKEN=***") ||
		!strings.Contains(redacted, "bridge-dash") {
		t.Fatalf("redactArgs=%q", redacted)
	}
}

// mutation 补强: 精确 argv/字段断言杀条件变异体。
func TestWireParseInspectCopyExact(t *testing.T) {
	copied, err := parseInspectCopy(wireInspectJSON,
		map[string]bool{"DASH_PASSWORD": true})
	if err != nil {
		t.Fatal(err)
	}
	wantArgs := []string{
		"-e", "BRIDGE_X=1", "-e", "PATH=/usr/bin",
		"-v", "/host/data:/data:rw", "-v", "/host/cfg:/cfg:ro",
		"-p", "127.0.0.1:8767:8767/tcp",
		"--network", "bridge-net", "--user", "1000:1000",
		"--cap-add", "NET_ADMIN",
		"--add-host", "host.docker.internal:host-gateway",
		"--dns", "1.1.1.1",
		"--health-cmd", "curl -f http://127.0.0.1:8767/healthz",
		"--health-interval", "30s", "--health-timeout", "5s",
		"--health-start-period", "10s", "--health-retries", "3",
		"--entrypoint", "/entry",
	}
	if strings.Join(copied.Args, "|") != strings.Join(wantArgs, "|") {
		t.Fatalf("args=%q\nwant=%q", copied.Args, wantArgs)
	}
	if strings.Join(copied.Command, " ") != "--flag serve --port 8767" {
		t.Fatalf("command=%q", copied.Command)
	}
	if copied.Restart != "unless-stopped" {
		t.Fatalf("restart=%q", copied.Restart)
	}
}

func TestWireParseInspectCopyExactBranches(t *testing.T) {
	for _, tc := range []struct {
		name, in, wantArgs, wantRestart string
	}{
		{"empty", `{}`, "", ""},
		{"bridge-net-skip", `{"HostConfig":{"NetworkMode":"bridge"}}`, "", ""},
		{"default-net-skip", `{"HostConfig":{"NetworkMode":"default"}}`, "", ""},
		{"none-net", `{"HostConfig":{"NetworkMode":"none"}}`, "--network|none", ""},
		{"restart-no", `{"HostConfig":{"RestartPolicy":{"Name":"no"}}}`, "", "no"},
		{"restart-always", `{"HostConfig":{"RestartPolicy":{"Name":"always"}}}`, "", "always"},
		{"health-none", `{"Config":{"Healthcheck":{"Test":["NONE"]}}}`, "--no-healthcheck", ""},
		{"health-empty-test", `{"Config":{"Healthcheck":{"Test":[]}}}`, "", ""},
		{"health-unknown", `{"Config":{"Healthcheck":{"Test":["FOO","x"]}}}`, "", ""},
		{"health-zero-durations", `{"Config":{"Healthcheck":{"Test":["CMD","true"]}}}`,
			"--health-cmd|true", ""},
		{"user-only", `{"Config":{"User":"root"}}`, "--user|root", ""},
		{"env-no-value", `{"Config":{"Env":["JUSTKEY"]}}`, "-e|JUSTKEY", ""},
	} {
		copied, err := parseInspectCopy(tc.in, nil)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if got := strings.Join(copied.Args, "|"); got != tc.wantArgs {
			t.Fatalf("%s args=%q want %q", tc.name, got, tc.wantArgs)
		}
		if copied.Restart != tc.wantRestart {
			t.Fatalf("%s restart=%q want %q", tc.name, copied.Restart, tc.wantRestart)
		}
	}
}

func TestWireEnvFileKeysExact(t *testing.T) {
	dir := t.TempDir()
	f1 := filepath.Join(dir, "a.env")
	f2 := filepath.Join(dir, "b.env")
	if err := os.WriteFile(f1, []byte("# comment\n\nKEY1=v1\n KEY2 = v2\nNOEQUALS\n=orphan\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f2, []byte("KEY3=v3\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	keys := envFileKeys([]string{f1, f2, filepath.Join(dir, "missing.env")})
	if len(keys) != 3 || !keys["KEY1"] || !keys["KEY2"] || !keys["KEY3"] {
		t.Fatalf("keys=%v", keys)
	}
	if keys["NOEQUALS"] || keys[""] || keys["# comment"] {
		t.Fatalf("keys leaked non-assignments: %v", keys)
	}
}

type wireFailRunner struct{ failOn string }

func (f *wireFailRunner) Run(_ context.Context, name string, args ...string) (string, error) {
	if strings.Contains(name+" "+strings.Join(args, " "), f.failOn) {
		return "", fmt.Errorf("injected %s", f.failOn)
	}
	return "ok", nil
}

func TestWireResolveAndInspectCopyErrors(t *testing.T) {
	tk := ticket("dash")
	tk.Image = "ghcr.io/cozzy1141/helloworld-bridge-control:v1"
	for _, failOn := range []string{"docker pull", "docker image inspect"} {
		a := &Agent{Runner: &wireFailRunner{failOn: failOn}}
		if _, err := a.resolveTagDigest(context.Background(), tk); err == nil {
			t.Fatalf("resolve must fail on %s", failOn)
		}
	}
	r := &wireRunner{exists: map[string]bool{},
		repoDigests: `["ghcr.io/cozzy1141/helloworld-bridge-control@sha256:bad",` +
			`"ghcr.io/cozzy1141/helloworld-bridge-control@` + digestNew + `"]`}
	a := &Agent{Runner: r}
	got, err := a.resolveTagDigest(context.Background(), tk)
	if err != nil || got != digestNew {
		t.Fatalf("resolve second valid=%q err=%v", got, err)
	}
	if copied := a.inspectCopy(context.Background(), "bridge-dash", nil); copied != nil {
		t.Fatalf("inspect error must fall back nil, got %+v", copied)
	}
	r2 := &wireRunner{exists: map[string]bool{"bridge-dash": true}, inspectJSON: "ok"}
	a2 := &Agent{Runner: r2}
	if copied := a2.inspectCopy(context.Background(), "bridge-dash", nil); copied != nil {
		t.Fatalf("unparseable inspect must fall back nil, got %+v", copied)
	}
	r3 := &wireRunner{exists: map[string]bool{"bridge-dash": true}, inspectJSON: wireInspectJSON}
	a3 := &Agent{Runner: r3}
	if copied := a3.inspectCopy(context.Background(), "bridge-dash", nil); copied == nil {
		t.Fatal("valid inspect must copy")
	}
}

func TestWireDockerRunArgsExact(t *testing.T) {
	tk := ticket("dash")
	copied := &copiedRun{Args: []string{"-v", "/h:/c"},
		Command: []string{"serve"}, Restart: "always"}
	got := dockerRunArgs(tk, "dash", ComponentSpec{Container: "bridge-dash"},
		"img@"+digestNew, copied)
	want := []string{"run", "-d", "--name", "bridge-dash", "--restart", "always",
		"--env-file", "/home/collin/.config/bridge/dash.env",
		"--env-file", "/home/collin/.config/bridge/account-node.env",
		"-v", "/h:/c", "img@" + digestNew, "serve"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("dash copied args=%q want %q", got, want)
	}
	got = dockerRunArgs(tk, "relay",
		ComponentSpec{Container: "bridge-relay", RunArgs: []string{"-p", "1:1"},
			Command: []string{"relay-cmd"}}, "img@"+digestNew, nil)
	want = []string{"run", "-d", "--name", "bridge-relay", "--restart",
		"unless-stopped", "-p", "1:1", "img@" + digestNew, "relay-cmd"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("relay args=%q want %q", got, want)
	}
	if !isDashComponent("dash", ComponentSpec{Container: "x"}) ||
		!isDashComponent("relay", ComponentSpec{Container: "my-dash-1"}) ||
		isDashComponent("relay", ComponentSpec{Container: "bridge-relay"}) {
		t.Fatal("isDashComponent table mismatch")
	}
	if got := redactArgs([]string{"-e"}); got != "-e" {
		t.Fatalf("redact trailing -e=%q", got)
	}
	if got := redactArgs([]string{"--env", "K=v", "-e", "PLAIN", "x"}); got !=
		"--env K=*** -e PLAIN x" {
		t.Fatalf("redact exact=%q", got)
	}
}

func TestWireBoundaryCases(t *testing.T) {
	copied, err := parseInspectCopy(`{"Config":{"Entrypoint":["/only"]},
		"HostConfig":{"PortBindings":{"443/tcp":[{"HostPort":"8443"},{"HostIp":"10.0.0.1","HostPort":"9443"}],
		"80/tcp":[{"HostPort":"8080"}]}}}`, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := "-p|8080:80/tcp|-p|8443:443/tcp|-p|10.0.0.1:9443:443/tcp|--entrypoint|/only"
	if got := strings.Join(copied.Args, "|"); got != want {
		t.Fatalf("ports/entrypoint args=%q want %q", got, want)
	}
	if len(copied.Command) != 0 {
		t.Fatalf("entrypoint-only command=%q", copied.Command)
	}
	tk := ticket("dash")
	got := dockerRunArgs(tk, "relay",
		ComponentSpec{Container: "bridge-relay", Command: []string{}},
		"img@"+digestNew, &copiedRun{Command: []string{"copied-cmd"}})
	if strings.Contains(strings.Join(got, " "), "copied-cmd") ||
		!strings.Contains(strings.Join(got, " "), "--restart unless-stopped") {
		t.Fatalf("empty spec command / restart fallback args=%q", got)
	}
	r := &wireRunner{exists: map[string]bool{},
		repoDigests: `["ghcr.io/cozzy1141/helloworld-bridge-control@sha256:bad"]`}
	a := &Agent{Runner: r}
	tk.Image = "ghcr.io/cozzy1141/helloworld-bridge-control:v1"
	if _, err := a.resolveTagDigest(context.Background(), tk); err == nil {
		t.Fatal("only-invalid RepoDigest must error")
	}
}
