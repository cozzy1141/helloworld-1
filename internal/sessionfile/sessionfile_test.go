package sessionfile

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEncodeCwd(t *testing.T) {
	got := EncodeCwd("/work/one-agent")
	if got != "--work-one-agent--" {
		t.Fatalf("got %q", got)
	}
	got = EncodeCwd("/Users/me/a.b_c:d")
	if got != "--Users-me-a.b_c-d--" {
		t.Fatalf("got %q", got)
	}
}

func TestResolvePathAndRewrite(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PI_CODING_AGENT_DIR", "")
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", "")

	cwd := "/work/one-agent"
	local := filepath.Join(DefaultDir(cwd), "2026-01-01T00-00-00-000Z_abc.jsonl")
	data := []byte(`{"type":"session","id":"abc","cwd":"/remote/one-agent","version":3}` + "\n" +
		`{"type":"message","id":"m1","content":"hello"}` + "\n")
	if err := WriteLocal(local, data); err != nil {
		t.Fatal(err)
	}

	args := []string{"--model", "x", "--session", local}
	p, ok := Resolve(args, cwd)
	if !ok || p.Kind != KindPath || !p.HasLocal || p.ExpectedID != "abc" {
		t.Fatalf("unexpected plan: %+v ok=%v", p, ok)
	}

	remote := p.RemotePath("/work/one-agent")
	want := "/tmp/.pi/agent/sessions/--work-one-agent--/2026-01-01T00-00-00-000Z_abc.jsonl"
	if remote != want {
		t.Fatalf("remote=%q want %q", remote, want)
	}

	argv := p.RemoteArgv(args, remote)
	joined := strings.Join(argv, "\x00")
	if !strings.Contains(joined, "--model\x00x") || !strings.Contains(joined, "--session\x00"+remote) {
		t.Fatalf("argv=%q", argv)
	}

	rewritten, ok := RewriteHeaderCwd(data, cwd)
	if !ok {
		t.Fatal("rewrite failed")
	}
	h, ok := ReadHeader(rewritten)
	if !ok || h.Cwd != cwd || h.ID != "abc" {
		t.Fatalf("header=%+v ok=%v", h, ok)
	}
	if !strings.Contains(string(rewritten), `"content":"hello"`) {
		t.Fatal("内容行被破坏")
	}
}

func TestFindByIDAndBasename(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("PI_CODING_AGENT_DIR", "")
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", "")
	cwd := "/work/x"
	dir := DefaultDir(cwd)
	name := "2026-01-01T00-00-00-000Z_sess-1.jsonl"
	data := []byte(`{"type":"session","id":"sess-1","cwd":"/work/x"}` + "\n")
	if err := WriteLocal(filepath.Join(dir, name), data); err != nil {
		t.Fatal(err)
	}
	if got := FindByID("sess-1", cwd, "", false); got != filepath.Join(dir, name) {
		t.Fatalf("FindByID=%q", got)
	}
	if got := FindByID("sess", cwd, "", true); got != filepath.Join(dir, name) {
		t.Fatalf("FindByID prefix=%q", got)
	}
	if got := FindByBasename(name, ""); got != filepath.Join(dir, name) {
		t.Fatalf("FindByBasename=%q", got)
	}
}

func TestRemoteArgvRemovesContinue(t *testing.T) {
	p := Plan{Kind: KindContinue}
	out := p.RemoteArgv([]string{"--continue", "--model", "m"}, "/tmp/x.jsonl")
	joined := strings.Join(out, "\x00")
	if strings.Contains(joined, "--continue") || !strings.Contains(joined, "--session\x00/tmp/x.jsonl") {
		t.Fatalf("out=%q", out)
	}
}

func TestWriteLocalIsAtomicAndPrivate(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.jsonl")
	if err := WriteLocal(path, []byte("x")); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("mode=%o", st.Mode().Perm())
	}
}

func TestResolveRemotePathUsesLocalSessionsDir(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("PI_CODING_AGENT_DIR", "")
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", "")
	t.Setenv("BRIDGE_REMOTE_SESSION_DIR", "")
	cwd := "/work/proj"
	remote := "/tmp/.pi/agent/sessions/--work-proj--/2026-01-01T00-00-00-000Z_remote.jsonl"
	p, ok := Resolve([]string{"--session", remote}, cwd)
	if !ok || p.HasLocal {
		t.Fatalf("plan=%+v ok=%v", p, ok)
	}
	want := filepath.Join(DefaultDir(cwd), filepath.Base(remote))
	if p.LocalPath != want {
		t.Fatalf("local=%q want %q", p.LocalPath, want)
	}
	if p.RemotePath("/work/proj") != remote {
		t.Fatalf("remote path lost: %q", p.RemotePath("/work/proj"))
	}
}
