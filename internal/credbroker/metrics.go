package credbroker

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/stickland1101/bridge/internal/metrics"
)

// handleMetrics serves the broker memory/caps snapshot on the admin
// plane only (0600 unix socket). It is deliberately not registered on
// DataHandler: the public data plane must not leak memory numbers.
// Scrape at low frequency (>=15s): MemorySnapshot reads MemStats.
func (s *Server) handleMetrics(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(s.metricsPayload())
}

func (s *Server) metricsPayload() map[string]any {
	total, prunedTotal := 0, int64(0)
	if s.Store != nil {
		total, prunedTotal = s.Store.CapsStats()
	}
	uptime := int64(0)
	if !s.startedAt.IsZero() {
		uptime = int64(time.Since(s.startedAt).Seconds())
	}
	return map[string]any{
		"name":              "cred-broker",
		"uptime_s":          uptime,
		"caps_total":        total,
		"caps_pruned_total": prunedTotal,
		"memory_snapshot":   metrics.MemorySnapshot(),
	}
}
