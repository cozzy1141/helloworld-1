package server

import (
	"io"
	"net/http"
	"os"

	"github.com/stickland1101/bridge/internal/archive"
)

// 文件搬运走 tar over HTTP，而不是 rsync：
//   - rsync 需要远端 shell，HF Space 没有
//   - rsync 全目录扫描在 1.8G 小机器上会打满磁盘 IO（上一版就是这么把 codeg 拖死的）
//
// tar 是流式、单次、可限流，代价是牺牲增量性——但可控。
const maxTarBytes = 2 << 30 // 2 GiB

// handleFSPut 接收 tar.gz 并解压到 dest。
func (s *Server) handleFSPut(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.cfg.ReadOnly {
		http.Error(w, "read-only backend", http.StatusForbidden)
		return
	}
	dest, err := s.resolvePath(r.URL.Query().Get("dest"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	if err := os.MkdirAll(dest, 0o755); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	n, err := archive.ExtractTarGz(io.LimitReader(r.Body, maxTarBytes), dest)
	if err != nil {
		http.Error(w, "extract: "+err.Error(), http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	writeJSON(w, map[string]any{"ok": true, "files": n, "dest": dest})
}

// handleFSGet 把 src 打包成 tar.gz 返回。
func (s *Server) handleFSGet(w http.ResponseWriter, r *http.Request) {
	src, err := s.resolvePath(r.URL.Query().Get("src"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	st, err := os.Stat(src)
	if err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if !st.IsDir() {
		http.Error(w, "src must be a directory", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Cache-Control", "no-store")
	if err := archive.TarGz(w, src, archive.Options{MaxFileSize: 256 << 20}); err != nil {
		logf("fs get %s: %v", src, err)
	}
}

// handleFSStat 探测远端路径状态，供控制面判断是否需要先推送。
func (s *Server) handleFSStat(w http.ResponseWriter, r *http.Request) {
	p, err := s.resolvePath(r.URL.Query().Get("path"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	st, err := os.Stat(p)
	if err != nil {
		w.Header().Set("Content-Type", "application/json")
		writeJSON(w, map[string]any{"exists": false, "path": p})
		return
	}
	files := 0
	if st.IsDir() {
		if f, err := os.Open(p); err == nil {
			if names, err := f.Readdirnames(64); err == nil {
				files = len(names)
			}
			f.Close()
		}
	}
	w.Header().Set("Content-Type", "application/json")
	writeJSON(w, map[string]any{
		"exists": true, "is_dir": st.IsDir(), "entries": files, "path": p,
	})
}
