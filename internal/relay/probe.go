package relay

import (
	"encoding/json"
	"net/http"
	"os"
	"time"
)

// handleProbe 是生产探针口：只读聚合 keeper/验收直读字段，ssh 只做写。
// 未知量（fatal/prune/growth 及读不到的 marker/流量）为 null，不填 0；
// 不含 token 或任何密钥值。GET only。
func (s *Server) handleProbe(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	wire := s.WireStats()
	version := os.Getenv("BRIDGE_VERSION_SHA")
	if version == "" {
		version = "unknown"
	}
	avail, total := probeDF(".")
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":                 true,
		"role":               "relay",
		"ts_unix":            time.Now().Unix(),
		"version_sha":        version,
		"healthy":            true,
		"fatal":              nil,
		"agents":             len(s.Agents()),
		"agents_zstd":        s.AgentsZstd(),
		"frames_in":          wire.FramesIn,
		"frames_out":         wire.FramesOut,
		"first_frame":        wire.FramesIn+wire.FramesOut > 0,
		"marker_applied":     probeJSONField("BRIDGE_DASH_DB_READ_MARKER", "applied"),
		"df_avail_bytes":     avail,
		"df_total_bytes":     total,
		"traffic_used_bytes": probeJSONField("BRIDGE_TRAFFIC_STATUS", "used_bytes"),
		"enable": map[string]any{
			"relay":            s.Enabled(),
			"dash_db_read":     os.Getenv("BRIDGE_DASH_DB_READ_ENABLE") == "1",
			"dash_db_read_set": os.Getenv("BRIDGE_DASH_DB_READ_ENABLE") != "",
		},
		"prune":  nil,
		"growth": nil,
	})
}

// probeJSONField 读 env 指向的 JSON 文件取一字段；任何缺失/解析失败=null。
func probeJSONField(env, field string) any {
	path := os.Getenv(env)
	if path == "" {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var doc map[string]any
	if json.Unmarshal(data, &doc) != nil {
		return nil
	}
	return doc[field]
}
