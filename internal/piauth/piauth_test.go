package piauth

import (
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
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
