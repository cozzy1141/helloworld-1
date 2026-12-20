package dash

import (
	"fmt"
	"sort"
	"strings"

	"github.com/stickland1101/bridge/internal/sched"
)

// LeaseReconcile compares the per-pool legacy lease observations with the
// rows the dash read path sees in the unified DB. It is a diagnostic only:
// the legacy files remain authoritative for the three-pool view, and a
// mismatch is reported instead of silently picking one side.
type LeaseReconcile struct {
	Status string               `json:"status"`
	Pools  []LeasePoolReconcile `json:"pools"`
	// Unmapped counts DB lease rows whose kind is not one of the three
	// leased-runtime pools (for example legacy shim "leased" rows). It is
	// reported for visibility and never folded into a pool count.
	Unmapped int    `json:"unmapped,omitempty"`
	Detail   string `json:"detail,omitempty"`
}

// LeasePoolReconcile is one pool's legacy-vs-DB row count.
type LeasePoolReconcile struct {
	Pool        string   `json:"pool"`
	LegacyPools []string `json:"legacy_pools,omitempty"`
	LegacyRows  int      `json:"legacy_rows"`
	DBRows      int      `json:"db_rows"`
	Status      string   `json:"status"`
	Detail      string   `json:"detail,omitempty"`
}

const leaseReconcileMismatch = "mismatch"

// leaseReconcilePools is deliberately ordered: the API contract should not
// depend on map iteration.
var leaseReconcilePools = []string{
	sched.LeaseKindColab,
	sched.LeaseKindKaggle,
	sched.LeaseKindModelScope,
}

func leasePoolKind(key string) string {
	switch strings.TrimSpace(key) {
	case "colab":
		return sched.LeaseKindColab
	case "kaggle":
		return sched.LeaseKindKaggle
	case "modelscope-cn", "modelscope-ai":
		return sched.LeaseKindModelScope
	default:
		return ""
	}
}

// reconcileLeasePools returns nil unless the unified DB lease read is enabled:
// without a DB read there is nothing to reconcile, and an absent diagnostic is
// more honest than a synthetic ok.
func reconcileLeasePools(tp *ThreePoolState, db *unifiedDashSources) *LeaseReconcile {
	if tp == nil || db == nil || !db.active || !db.leases.enabled {
		return nil
	}
	out := &LeaseReconcile{Pools: make([]LeasePoolReconcile, 0, len(leaseReconcilePools))}

	legacy := map[string]int{}
	names := map[string][]string{}
	for _, src := range tp.Sources {
		kind := leasePoolKind(src.Key)
		if kind == "" {
			continue
		}
		legacy[kind] += src.Total
		names[kind] = append(names[kind], src.Key)
	}
	dbRows := map[string]int{}
	unmapped := 0
	for _, l := range db.colabLeases {
		kind := l.LeaseKind()
		if kind == "" {
			kind = sched.LeaseKindColab
		}
		switch kind {
		case sched.LeaseKindColab, sched.LeaseKindKaggle, sched.LeaseKindModelScope:
			dbRows[kind]++
		default:
			unmapped++
		}
	}
	out.Unmapped = unmapped

	worst := DataSourceStatusOK
	for _, pool := range leaseReconcilePools {
		e := LeasePoolReconcile{
			Pool: pool, LegacyPools: append([]string(nil), names[pool]...),
			LegacyRows: legacy[pool], DBRows: dbRows[pool],
		}
		sort.Strings(e.LegacyPools)
		switch {
		case db.leases.err != nil:
			e.Status = DataSourceStatusError
			e.Detail = db.leases.err.Error()
		case !db.leases.observed:
			e.Status = DataSourceStatusNoData
			e.Detail = "bridge.db leases 未观测"
		case e.LegacyRows == e.DBRows:
			e.Status = DataSourceStatusOK
			e.Detail = fmt.Sprintf("legacy=%d db=%d", e.LegacyRows, e.DBRows)
		default:
			e.Status = leaseReconcileMismatch
			e.Detail = fmt.Sprintf("legacy=%d db=%d delta=%+d", e.LegacyRows, e.DBRows, e.DBRows-e.LegacyRows)
		}
		out.Pools = append(out.Pools, e)
		worst = worseLeaseReconcileStatus(worst, e.Status)
	}
	out.Status = worst
	switch worst {
	case DataSourceStatusError:
		out.Detail = "bridge.db 租约读取失败"
	case DataSourceStatusNoData:
		out.Detail = "bridge.db 租约未观测，不能按 0 对账"
	case leaseReconcileMismatch:
		out.Detail = "逐池行数不一致：legacy 文件仍是三池视图权威，先核对缺失/重复租约"
	}
	return out
}

func worseLeaseReconcileStatus(a, b string) string {
	rank := func(s string) int {
		switch s {
		case DataSourceStatusError:
			return 3
		case DataSourceStatusNoData:
			return 2
		case leaseReconcileMismatch:
			return 1
		default:
			return 0
		}
	}
	if rank(b) > rank(a) {
		return b
	}
	return a
}
