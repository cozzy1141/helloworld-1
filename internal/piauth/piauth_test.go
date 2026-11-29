package piauth

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/server"
)

const testToken = "0123456789abcdef0123456789abcdef"

// testEnv 搭一个带 fs 端点的测试服务端 + 指过去的 client，并把 HOME 指向
// 一份含三份 pi 配置文件的临时目录。
func testEnv(t *testing.T) (*client.Client, string, string) {
	t.Helper()
	home := t.TempDir()
	agentDir := filepath.Join(home, ".pi", "agent")
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"auth.json":     `{"gptload":{"type":"str","key":"k"}}`,
		"models.json":   `{"v":1}`,
		"settings.json": `{"defaultModel":"hy4-flash-free"}`,
	} {
		if err := os.WriteFile(filepath.Join(agentDir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", home)

	root := t.TempDir()
	srv := httptest.NewServer(server.New(server.Config{
		Token:        testToken,
		Name:         "t",
		MaxOutput:    1 << 20,
		AllowedRoots: []string{root},
	}).Handler())
	t.Cleanup(srv.Close)
	c := client.New(client.Backend{Name: "t", URL: srv.URL, Token: testToken})
	return c, root, agentDir
}

func TestSyncPushesMissingFiles(t *testing.T) {
	c, root, agentDir := testEnv(t)
	ctx := context.Background()
	remoteDir := filepath.Join(root, ".pi", "agent")

	Sync(ctx, c, remoteDir, t.Logf)
	for _, name := range Files {
		want, err := os.ReadFile(filepath.Join(agentDir, name))
		if err != nil {
			t.Fatal(err)
		}
		got, err := c.GetFile(ctx, remoteDir+"/"+name)
		if err != nil || string(got) != string(want) {
			t.Fatalf("%s 未推上去: %q %v", name, got, err)
		}
	}
}

func TestSyncRepushesChangedContent(t *testing.T) {
	c, root, agentDir := testEnv(t)
	ctx := context.Background()
	remoteDir := filepath.Join(root, ".pi", "agent")

	Sync(ctx, c, remoteDir, t.Logf)
	// 控制面改了 models.json：必须覆盖远端旧副本（不只首次推）。
	if err := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(`{"v":2,"compat":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	Sync(ctx, c, remoteDir, t.Logf)
	got, err := c.GetFile(ctx, remoteDir+"/models.json")
	if err != nil || string(got) != `{"v":2,"compat":true}` {
		t.Fatalf("改动内容未覆盖: %q %v", got, err)
	}
	// 内容没变再调一次：远端仍一致（幂等）。
	Sync(ctx, c, remoteDir, t.Logf)
	got, err = c.GetFile(ctx, remoteDir+"/models.json")
	if err != nil || string(got) != `{"v":2,"compat":true}` {
		t.Fatalf("幂等调用后内容变了: %q %v", got, err)
	}
}

func TestRemoteAgentDir(t *testing.T) {
	t.Setenv("BRIDGE_REMOTE_AGENT_DIR", "")
	h := client.Health{PiAgentDir: "/x/agent", PiSessionDir: "/x/sessions", ChildHome: "/home/c"}
	if got := RemoteAgentDir(h); got != "/x/agent" {
		t.Fatalf("agentDir = %q", got)
	}
	if got := RemoteAgentDir(client.Health{ChildHome: "/home/c"}); got != "/home/c/.pi/agent" {
		t.Fatalf("child_home 推导错误: %q", got)
	}
	if got := RemoteAgentDir(client.Health{}); got != "/tmp/.pi/agent" {
		t.Fatalf("兜底错误: %q", got)
	}
	t.Setenv("BRIDGE_REMOTE_AGENT_DIR", "/env/agent/")
	if got := RemoteAgentDir(h); got != "/env/agent" {
		t.Fatalf("环境变量应优先: %q", got)
	}
}

// SyncAll 应把认证推给每一个 kind=colab 且有 listen.backend 端口的后端，
// 而不是只推给主目标；非 colab 策略跳过。
func TestSyncAllPushesToAllColabBackends(t *testing.T) {
	home := t.TempDir()
	agentDir := filepath.Join(home, ".pi", "agent")
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"auth.json":     `{"gptload":{"type":"str","key":"k"}}`,
		"models.json":   `{"v":1}`,
		"settings.json": `{"defaultModel":"hy4-flash-free"}`,
	} {
		if err := os.WriteFile(filepath.Join(agentDir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", home)

	tokFile := filepath.Join(home, "colab.token")
	if err := os.WriteFile(tokFile, []byte(testToken), 0o600); err != nil {
		t.Fatal(err)
	}

	// 两个测试服务端共用一个 root（远端目录相同），分别代表两个池后端。
	root := t.TempDir()
	type backend struct {
		srv *httptest.Server
		c   *client.Client
	}
	var backends []backend
	for i := 0; i < 2; i++ {
		srv := httptest.NewServer(server.New(server.Config{
			Token:        testToken,
			Name:         "t",
			MaxOutput:    1 << 20,
			AllowedRoots: []string{root},
		}).Handler())
		t.Cleanup(srv.Close)
		c := client.New(client.Backend{Name: "t", URL: srv.URL, Token: testToken})
		backends = append(backends, backend{srv, c})
	}

	// 执行端策略目录：两个 colab 后端 + 一个常驻后端（应跳过）。
	execDir := t.TempDir()
	for i, b := range backends {
		u := strings.TrimPrefix(b.srv.URL, "http://")
		_, portStr, err := net.SplitHostPort(u)
		if err != nil {
			t.Fatal(err)
		}
		port, err := strconv.Atoi(portStr)
		if err != nil {
			t.Fatal(err)
		}
		pol := map[string]any{
			"version":    1,
			"name":       fmt.Sprintf("colab-%c", 'x'+i),
			"kind":       "colab",
			"token_file": tokFile,
			"lease_file": "~/.config/bridge/colab-lease.json",
			"listen":     map[string]any{"backend": port},
		}
		raw, err := json.Marshal(pol)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(execDir, fmt.Sprintf("colab-%c.json", 'x'+i)), raw, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	plain := map[string]any{"version": 1, "name": "agent", "token_file": tokFile, "listen": map[string]any{"backend": 19001}}
	raw, _ := json.Marshal(plain)
	if err := os.WriteFile(filepath.Join(execDir, "agent.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	var logs []string
	logf := func(format string, args ...any) { logs = append(logs, fmt.Sprintf(format, args...)) }
	ctx := context.Background()
	remoteDir := filepath.Join(root, ".pi", "agent")
	SyncAll(ctx, backends[0].c, remoteDir, execDir, logf)

	// 三份文件都应推上去（任一后端读到即证明主目标 + 直推都走了）。
	for _, name := range Files {
		want, err := os.ReadFile(filepath.Join(agentDir, name))
		if err != nil {
			t.Fatal(err)
		}
		got, err := backends[1].c.GetFile(ctx, remoteDir+"/"+name)
		if err != nil || string(got) != string(want) {
			t.Fatalf("%s 未推到第二个后端: %q %v", name, got, err)
		}
	}
	// 两个 colab 后端都应被直推，常驻后端不应出现。
	joined := strings.Join(logs, "\n")
	for _, want := range []string{"backend=colab-x", "backend=colab-y"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("应直推 %s，日志：\n%s", want, joined)
		}
	}
	if strings.Contains(joined, "backend=agent") {
		t.Fatalf("常驻后端不应被直推，日志：\n%s", joined)
	}
}
