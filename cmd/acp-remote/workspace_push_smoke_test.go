package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/archive"
	"github.com/stickland1101/bridge/internal/client"
)

// countingWriter 只统计真正写进 spool 的 tar.gz 字节数。
type countingWriter struct {
	w interface{ Write([]byte) (int, error) }
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

// tarWorkspaceClient 的 PushDirStream 走真实的 archive.TarGz 打包到 spool，
// 只把网络传输换成计数；用于三模式冒烟，不 mock 打包本身。
type tarWorkspaceClient struct {
	spoolDir string
	pushed   int
	tarBytes int64
}

func (c *tarWorkspaceClient) Stat(context.Context, string) (client.StatResp, error) {
	return client.StatResp{}, nil
}
func (c *tarWorkspaceClient) GetFile(context.Context, string) ([]byte, error) { return nil, nil }
func (c *tarWorkspaceClient) PutFile(context.Context, string, string, []byte, int64) error {
	return nil
}
func (c *tarWorkspaceClient) Exec(context.Context, client.ExecReq, func(client.Event)) (int, error) {
	return 0, nil
}
func (c *tarWorkspaceClient) PushDirStream(_ context.Context, localDir, _ string, maxBytes int64) (int64, error) {
	c.pushed++
	f, err := os.CreateTemp(c.spoolDir, "bridge-push-*.tar.gz")
	if err != nil {
		return 0, err
	}
	cw := &countingWriter{w: f}
	err = archive.TarGz(cw, localDir, archive.Options{MaxFileSize: maxBytes})
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	c.tarBytes = cw.n
	return cw.n, err
}

func TestWorkspacePushSmokeModes(t *testing.T) {
	files := make(map[string]string, 200)
	for i := 0; i < 200; i++ {
		files[fmt.Sprintf("dir%02d/file%03d.txt", i%10, i)] = strings.Repeat("x", 512)
	}
	local := writeWorkspace(t, files)

	// shadow-flag 覆盖新开关：mode=on + BRIDGE_PUSH_SHADOW=1 仍必须走 shadow。
	for _, tc := range []struct{ name, mode, shadow string }{
		{"on", "on", ""},
		{"shadow", "shadow", ""},
		{"off", "off", ""},
		{"shadow-flag", "on", "1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mode := tc.mode
			effective := mode
			if tc.shadow != "" && mode != "off" {
				effective = "shadow"
			}
			manifestDir := t.TempDir()
			spoolDir := t.TempDir()
			t.Setenv("BRIDGE_WORKSPACE_PUSH_MODE", mode)
			t.Setenv("BRIDGE_PUSH_SHADOW", tc.shadow)
			t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
			c := &tarWorkspaceClient{spoolDir: spoolDir}
			r := &acpRunner{
				f:                  &acpFlags{syncMode: "push", syncMaxMB: 64},
				cfg:                &acpConfig{localCwd: local, remoteCwd: "/work/smoke", trace: "t-smoke", lane: "lane-smoke"},
				dispatchExternalID: "session-smoke",
				logf:               t.Logf,
			}
			_, transferred, err := r.pushWorkspaceWithMode(context.Background(), c, "smoke", local, "/work/smoke", 64<<20)
			if err != nil {
				t.Fatal(err)
			}

			var pushFiles int
			var maxPushFile int64
			entries, _ := os.ReadDir(spoolDir)
			for _, e := range entries {
				st, _ := e.Info()
				pushFiles++
				if st.Size() > maxPushFile {
					maxPushFile = st.Size()
				}
			}
			if maxPushFile > 10<<20 {
				t.Fatalf("%s: 产生了 >10MB 的 push 文件: %d", mode, maxPushFile)
			}

			manEntries, _ := os.ReadDir(manifestDir)
			var manifests []string
			for _, e := range manEntries {
				if strings.HasPrefix(e.Name(), "workspace-push-") && strings.HasSuffix(e.Name(), ".json") {
					manifests = append(manifests, filepath.Join(manifestDir, e.Name()))
				}
			}

			switch effective {
			case "on":
				if c.pushed != 1 || !transferred || pushFiles != 1 {
					t.Fatalf("on: pushed=%d transferred=%v push_files=%d", c.pushed, transferred, pushFiles)
				}
				if len(manifests) != 1 {
					t.Fatalf("on: manifest 数 = %d", len(manifests))
				}
			case "shadow":
				if c.pushed != 0 || transferred || pushFiles != 0 {
					t.Fatalf("shadow: pushed=%d transferred=%v push_files=%d", c.pushed, transferred, pushFiles)
				}
				if len(manifests) != 1 {
					t.Fatalf("shadow: manifest 数 = %d", len(manifests))
				}
			case "off":
				if c.pushed != 0 || transferred || pushFiles != 0 {
					t.Fatalf("off: pushed=%d transferred=%v push_files=%d", c.pushed, transferred, pushFiles)
				}
				if len(manifests) != 0 {
					t.Fatalf("off: manifest 数 = %d", len(manifests))
				}
			}

			if len(manifests) == 0 {
				return
			}
			raw, err := os.ReadFile(manifests[0])
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("%s manifest:\n%s", tc.name, raw)
			if !strings.Contains(string(raw), fmt.Sprintf(`"entry_count": %d`, len(files))) {
				t.Fatalf("%s: manifest 未覆盖 100%% 文件（期望 %d）:\n%s", mode, len(files), raw)
			}
			if effective == "shadow" && !strings.Contains(string(raw), `"phase": "shadow"`) {
				t.Fatalf("shadow manifest phase 不对:\n%s", raw)
			}
			if effective == "on" && !strings.Contains(string(raw), `"phase": "done"`) {
				t.Fatalf("on manifest phase 不对:\n%s", raw)
			}
		})
	}
}
