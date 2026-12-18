package main

// MIGRATION-WORKTREE-PRESERVE（20261218）：现网形态回归。
//
// 6159 crawl21 两次迁移丢 clone、6183 complete25 迁移丢 /work/okx：
//   - 发现脚本只覆盖 /work/*-*，漏掉 /work/okx 这类无连字符的租约仓库目录；
//   - 干净 clone（有本地分支/提交、status 为空）完全不打包；
//   - 服务端 tar 默认跳过 .git，整包恢复后只剩工作树，git 状态丢失。
// 测试用真实 git 复现「干净 clone -> 迁移 -> 再迁移」全链路。

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/archive"
	"github.com/stickland1101/bridge/internal/client"
)

var _ isoGitSource = (*client.Client)(nil)

type liveCloneSource struct {
	discoveryOut string
	tarCalls     int
	gitTarCalls  int
}

func (s *liveCloneSource) Exec(ctx context.Context, r client.ExecReq, onEvent func(client.Event)) (int, error) {
	joined := strings.Join(r.Argv, " ")
	if strings.Contains(joined, "printf 'DIR") && s.discoveryOut != "" {
		if onEvent != nil {
			onEvent(client.Event{D: s.discoveryOut})
		}
		return 0, nil
	}
	return runLocalExec(ctx, r, onEvent)
}

func (s *liveCloneSource) GetTar(ctx context.Context, src string) (io.ReadCloser, error) {
	s.tarCalls++
	var buf bytes.Buffer
	if err := archive.TarGz(&buf, src, archive.Options{MaxFileSize: 256 << 20}); err != nil {
		return nil, err
	}
	return io.NopCloser(bytes.NewReader(buf.Bytes())), nil
}

func (s *liveCloneSource) GetTarWithGit(ctx context.Context, src string) (io.ReadCloser, error) {
	s.gitTarCalls++
	var buf bytes.Buffer
	if err := archive.TarGz(&buf, src, archive.Options{MaxFileSize: 256 << 20, IncludeGit: true}); err != nil {
		return nil, err
	}
	return io.NopCloser(bytes.NewReader(buf.Bytes())), nil
}

func TestLiveShapeCleanClonePreservedAcrossTwoMigrations(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git 不可用")
	}
	root := t.TempDir()
	runGit := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t",
			"GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git -C %s %v: %v\n%s", dir, args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	origin := filepath.Join(root, "origin")
	if err := os.MkdirAll(origin, 0o755); err != nil {
		t.Fatal(err)
	}
	runGit(origin, "init", "-q")
	if err := os.WriteFile(filepath.Join(origin, "README.md"), []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(origin, "add", "-A")
	runGit(origin, "commit", "-q", "-m", "base")

	// 现网租约仓库形态：直接 checkout 在 /work/okx（非 *-* 隔离目录）。
	cloneDir := filepath.Join(root, "okx")
	if out, err := exec.Command("git", "clone", "-q", origin, cloneDir).CombinedOutput(); err != nil {
		t.Fatalf("clone: %v\n%s", err, out)
	}
	runGit(cloneDir, "checkout", "-q", "-b", "fix/okx-local")
	if err := os.WriteFile(filepath.Join(cloneDir, "local.txt"), []byte("local commit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(cloneDir, "add", "-A")
	runGit(cloneDir, "commit", "-q", "-m", "local work")
	wantHead := runGit(cloneDir, "rev-parse", "HEAD")

	// 干净 clone：工作树没有未提交改动，旧实现直接跳过不打包。
	if got := runGit(cloneDir, "status", "--porcelain"); got != "" {
		t.Fatalf("precondition: clone should be clean, got %q", got)
	}
	stage := func(attempt string) *isolationHarvest {
		t.Helper()
		src := &liveCloneSource{discoveryOut: fmt.Sprintf("DIR\t%s\t%d\t%d\n", cloneDir, time.Now().Unix(), 4096)}
		h := harvestIsolation(context.Background(), src, attempt, nil, time.Now().Add(-time.Minute))
		if h.Unreachable || len(h.Dirs) != 1 {
			t.Fatalf("%s harvest=%+v err=%v", attempt, h.Dirs, h.Err)
		}
		if h.Dirs[0].Spool == "" {
			t.Fatalf("%s: clean clone was not harvested (spool empty), warnings=%v", attempt, h.Dirs[0].Warnings)
		}
		if src.gitTarCalls == 0 {
			t.Fatalf("%s: harvest did not request git metadata (tarCalls=%d gitTarCalls=%d)", attempt, src.tarCalls, src.gitTarCalls)
		}
		return h
	}
	restore := func(h *isolationHarvest, attempt string) {
		t.Helper()
		if err := os.RemoveAll(cloneDir); err != nil {
			t.Fatal(err)
		}
		res, err := restoreIsolationWork(context.Background(), &localIsoTarget{}, h, "tr-"+attempt)
		if err != nil {
			t.Fatalf("%s restore: %v", attempt, err)
		}
		if len(res.Restored) != 1 || res.Restored[0] != cloneDir {
			t.Fatalf("%s restored=%v warnings=%v", attempt, res.Restored, res.Warnings)
		}
		if _, err := os.Stat(filepath.Join(cloneDir, ".git")); err != nil {
			t.Fatalf("%s: restored clone lost .git: %v (warnings=%v)", attempt, err, res.Warnings)
		}
		if got := runGit(cloneDir, "rev-parse", "HEAD"); got != wantHead {
			t.Fatalf("%s: restored HEAD=%s want %s", attempt, got, wantHead)
		}
		if got := runGit(cloneDir, "rev-parse", "--abbrev-ref", "HEAD"); got != "fix/okx-local" {
			t.Fatalf("%s: restored branch=%s", attempt, got)
		}
		if got := runGit(cloneDir, "status", "--porcelain"); got != "" {
			t.Fatalf("%s: restored status=%q", attempt, got)
		}
	}

	// 第一次迁移。
	h1 := stage("mig1")
	restore(h1, "mig1")
	h1.cleanup()

	// target 上继续工作后再迁移一次（两次迁移都不许丢 clone / git 状态）。
	if err := os.WriteFile(filepath.Join(cloneDir, "second.txt"), []byte("second\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(cloneDir, "add", "-A")
	runGit(cloneDir, "commit", "-q", "-m", "second work")
	wantHead = runGit(cloneDir, "rev-parse", "HEAD")
	h2 := stage("mig2")
	restore(h2, "mig2")
	h2.cleanup()
}

func TestIsolationDiscoveryCoversPlainWorkRepoDirs(t *testing.T) {
	const dir = "/work/okx"
	now := time.Now().Unix()
	src := isoTestSource(4096, " M main.go\n")
	src.discovery = fmt.Sprintf("DIR\t%s\t%d\t%d\n", dir, now, 4096)
	src.repos = "REPO\t" + dir + "\n"
	src.repoInfo = "@HEAD\n" + testHead + "\n@BRANCH\nfix/okx\n@STATUS\n M main.go\n" +
		"@UNTRACKED\n@GITDIR\n" + dir + "/.git\n@ENDMULTI\n"
	h := harvestIsolation(context.Background(), src, "complete25", nil, time.Now())
	defer h.cleanup()
	if len(h.Dirs) != 1 || h.Dirs[0].Path != dir {
		t.Fatalf("harvest dirs=%+v err=%v", h.Dirs, h.Err)
	}
	if len(src.execs) == 0 || !strings.Contains(src.execs[0], "/work/*;") {
		t.Fatalf("discovery script must scan /work/* (including /work/okx): %q", src.execs)
	}
}
