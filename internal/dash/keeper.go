package dash

import (
	"net/http"

	"github.com/stickland1101/bridge/internal/keepersnap"
)

// handleKeeperSnapshot 返回 keeper 只读复合快照。
//
// 只接受 GET；读取路径不触碰任何写接口，鉴权沿用 Handler 的既有认证链
// （与 /api/state 等只读视图同级）。响应受 keepersnap.MaxOutputBytes 限制。
func (c *Collector) handleKeeperSnapshot(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "只接受 GET", http.StatusMethodNotAllowed)
		return
	}
	cfg := keepersnap.DefaultConfig()
	if c.cfg.KeeperSnapshot != nil {
		cfg = *c.cfg.KeeperSnapshot
	}
	snap := keepersnap.Collect(cfg)
	b, err := keepersnap.Marshal(snap)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(b)
}
