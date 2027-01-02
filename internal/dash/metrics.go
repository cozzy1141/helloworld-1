package dash

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/stickland1101/bridge/internal/metrics"
)

// handleMetrics serves the dash memory snapshot. It is routed inside
// Collector.Handler's suffix switch, so it always passes auth and the
// password gate (dash is reachable through the public tunnel; unlike
// relay it is never unauthenticated). Scrape at low frequency (>=15s):
// MemorySnapshot reads MemStats. gomemlimit_bytes/gogc_percent are the
// readback surface for the memtune/compose memory caps.
func (c *Collector) handleMetrics(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(c.metricsPayload())
}

func (c *Collector) metricsPayload() map[string]any {
	uptime := int64(0)
	if !c.startedAt.IsZero() {
		uptime = int64(time.Since(c.startedAt).Seconds())
	}
	pushes := c.StatePushStats()
	return map[string]any{
		"name":            "dash",
		"uptime_s":        uptime,
		"rev":             pushes.LastRev,
		"state_pushes":    pushes,
		"memory_snapshot": metrics.MemorySnapshot(),
	}
}
