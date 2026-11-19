package main

import (
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/server"
	"github.com/stickland1101/bridge/internal/sessionfile"
)

func testSessionEnv(t *testing.T) (cwd, remoteRoot string, c *client.Client) {
	t.Helper()
	home := t.TempDir()
	remoteRoot = t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PI_CODING_AGENT_DIR", "")
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", "")
	t.Setenv("BRIDGE_REMOTE_SESSION_DIR", remoteRoot)

	cwd = filepath.Join(t.TempDir(), "project")
	if err := os.MkdirAll(cwd, 0o755); err != nil {
		t.Fatal(err)
	}
	token := "test-token-0123456789"
	srv := httptest.NewServer(server.New(server.Config{
		Token:        token,
		AllowedRoots: []string{remoteRoot},
		MaxJobs:      2,
	}).Handler())
	t.Cleanup(srv.Close)
	return cwd, remoteRoot, client.New(client.Backend{Name: "test", URL: srv.URL, Token: token})
}

func writeLocalSession(t *testing.T, cwd, id, cwdInHeader string, body string) (path string, data []byte) {
	t.Helper()
	path = filepath.Join(sessionfile.DefaultDir(cwd), "2026-01-01T00-00-00-000Z_"+id+".jsonl")
	data = []byte(`{"type":"session","id":"` + id + `","cwd":"` + cwdInHeader + `","version":3}` + "\n" + body)
	if err := sessionfile.WriteLocal(path, data); err != nil {
		t.Fatal(err)
	}
	return path, data
}

func TestPrepareSessionPushesAndPullBack(t *testing.T) {
	cwd, _, c := testSessionEnv(t)
	remoteCwd := "/work/project"
	localPath, localData := writeLocalSession(t, cwd, "sess-1", cwd, `{"type":"message","id":"m1","content":"hi"}`+"\n")

	plan := sessionfile.Plan{Kind: sessionfile.KindPath, LocalPath: localPath, ExpectedID: "sess-1", HasLocal: true}
	remotePath, ok := prepareSession(context.Background(), c, plan, cwd, remoteCwd, &logger{})
	if !ok {
		t.Fatal("prepare failed")
	}
	wantPath := filepath.Join(sessionfile.RemoteSessionsRoot(), sessionfile.EncodeCwd(remoteCwd), filepath.Base(localPath))
	if remotePath != wantPath {
		t.Fatalf("remote=%q want %q", remotePath, wantPath)
	}
	got, err := c.GetFile(context.Background(), remotePath)
	if err != nil {
		t.Fatal(err)
	}
	h, ok := sessionfile.ReadHeader(got)
	if !ok || h.Cwd != remoteCwd || h.ID != "sess-1" {
		t.Fatalf("remote header=%+v ok=%v", h, ok)
	}
	if !strings.Contains(string(got), `"content":"hi"`) {
		t.Fatalf("remote body=%s", got)
	}

	// 模拟执行端追加了一轮消息；finish 应拉回并保留本地 cwd。
	appendRemote := append(got, []byte(`{"type":"message","id":"m2","content":"remote"}`+"\n")...)
	if err := sessionfile.WriteLocal(remotePath, appendRemote); err != nil {
		t.Fatal(err)
	}
	finishSession(context.Background(), c, plan, cwd, remoteCwd, remotePath, &logger{})
	local, err := os.ReadFile(localPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(local) <= len(localData) || !strings.Contains(string(local), `"content":"remote"`) {
		t.Fatalf("local not pulled: %s", local)
	}
	if h, _ := sessionfile.ReadHeader(local); h.Cwd != cwd {
		t.Fatalf("local header cwd=%q", h.Cwd)
	}
}

func TestPrepareSessionPrefersNewerRemote(t *testing.T) {
	cwd, _, c := testSessionEnv(t)
	remoteCwd := "/work/project"
	localPath, _ := writeLocalSession(t, cwd, "sess-2", cwd, `{"type":"message","id":"m1"}`+"\n")
	plan := sessionfile.Plan{Kind: sessionfile.KindPath, LocalPath: localPath, ExpectedID: "sess-2", HasLocal: true}
	remotePath := plan.RemotePath(remoteCwd)
	newer := []byte(`{"type":"session","id":"sess-2","cwd":"` + remoteCwd + `"}` + "\n" +
		`{"type":"message","id":"m1"}` + "\n" +
		`{"type":"message","id":"m2","content":"from-remote"}` + "\n")
	if err := sessionfile.WriteLocal(remotePath, newer); err != nil {
		t.Fatal(err)
	}
	if _, ok := prepareSession(context.Background(), c, plan, cwd, remoteCwd, &logger{}); !ok {
		t.Fatal("prepare failed")
	}
	local, _ := os.ReadFile(localPath)
	if !strings.Contains(string(local), "from-remote") {
		t.Fatalf("newer remote was not pulled: %s", local)
	}
}

func TestFinishNewSessionAndIDMismatch(t *testing.T) {
	cwd, _, c := testSessionEnv(t)
	remoteCwd := "/work/project"
	remotePath := filepath.Join(sessionfile.RemoteSessionsRoot(), sessionfile.EncodeCwd(remoteCwd), "2026-01-01T00-00-00-000Z_new.jsonl")
	data := []byte(`{"type":"session","id":"new","cwd":"` + remoteCwd + `"}` + "\n" + `{"type":"message","id":"m1"}` + "\n")
	if err := sessionfile.WriteLocal(remotePath, data); err != nil {
		t.Fatal(err)
	}
	plan := sessionfile.Plan{Kind: sessionfile.KindNew, LocalDir: sessionfile.DefaultDir(cwd)}
	finishSession(context.Background(), c, plan, cwd, remoteCwd, remotePath, &logger{})
	target := filepath.Join(plan.LocalDir, filepath.Base(remotePath))
	local, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if h, _ := sessionfile.ReadHeader(local); h.Cwd != cwd {
		t.Fatalf("local header cwd=%q", h.Cwd)
	}

	// 执行端文件 id 变了：不能覆盖已有本地历史。
	localPath, before := writeLocalSession(t, cwd, "expected", cwd, `{"type":"message","id":"old"}`+"\n")
	badPlan := sessionfile.Plan{Kind: sessionfile.KindPath, LocalPath: localPath, ExpectedID: "expected", HasLocal: true}
	badRemote := filepath.Join(sessionfile.RemoteSessionsRoot(), sessionfile.EncodeCwd(remoteCwd), filepath.Base(localPath))
	bad := []byte(`{"type":"session","id":"other","cwd":"` + remoteCwd + `"}` + "\n")
	if err := sessionfile.WriteLocal(badRemote, bad); err != nil {
		t.Fatal(err)
	}
	finishSession(context.Background(), c, badPlan, cwd, remoteCwd, badRemote, &logger{})
	after, _ := os.ReadFile(localPath)
	if string(after) != string(before) {
		t.Fatalf("local history was overwritten: %s", after)
	}
}

func TestTrackerSeesSessionFile(t *testing.T) {
	var tr sessionfile.Tracker
	tr.Observe([]byte(`{"type":"response","command":"get_state","success":true,"data":{"sess`))
	tr.Observe([]byte(`ionId":"abc","sessionFile":"/tmp/.pi/agent/sessions/x.jsonl"}}` + "\n"))
	if tr.Path() != "/tmp/.pi/agent/sessions/x.jsonl" || tr.ID() != "abc" {
		t.Fatalf("path=%q id=%q", tr.Path(), tr.ID())
	}
}
