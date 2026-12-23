package relaybytes

// Settlement view for relay per-face wire counters. Storage stays in the
// unified bridge DB (metrics_samples); this package only aggregates the rows
// and reconciles them against the live relay-status snapshot.

import (
	"sort"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/relayctl"
)

// Live is one group's counters from relay-status.json.
type Live struct {
	Pool  string            `json:"pool"`
	Group string            `json:"group"`
	Mode  string            `json:"mode,omitempty"`
	Epoch string            `json:"epoch,omitempty"`
	AtMS  int64             `json:"at_ms,omitempty"`
	Faces map[string]uint64 `json:"faces"`
}

// FromStatus extracts byte faces. A group without a wire snapshot is absent,
// not an observed zero. An empty pool is kept as "unknown" so it can never be
// silently counted as resident.
func FromStatus(st *relayctl.StatusFile) []Live {
	if st == nil {
		return nil
	}
	out := make([]Live, 0, len(st.Groups))
	for _, g := range st.Groups {
		if g.Wire == nil {
			continue
		}
		faces := g.Wire.ByteFaces()
		if len(faces) == 0 {
			continue
		}
		pool := g.Wire.Pool
		if pool == "" {
			pool = "unknown"
		}
		group := g.ID
		if group == "" {
			group = "(none)"
		}
		atMS := g.Updated * 1000
		if atMS == 0 {
			atMS = st.Updated * 1000
		}
		out = append(out, Live{Pool: pool, Group: group, Mode: g.Wire.Mode, Epoch: g.Wire.Epoch, AtMS: atMS, Faces: faces})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Pool != out[j].Pool {
			return out[i].Pool < out[j].Pool
		}
		return out[i].Group < out[j].Group
	})
	return out
}

// PoolSummary is the per-pool, per-face current total. Faces are never summed
// into one number: payload is carried inside tunnel and adding them would
// double count.
type PoolSummary struct {
	Pool         string            `json:"pool"`
	Groups       int               `json:"groups"`
	ObservedAtMS int64             `json:"observed_at_ms"`
	Faces        map[string]uint64 `json:"faces"`
}

type metricKey struct{ pool, group, face string }

func latest(metrics []bridgedb.RelayWireMetric) map[metricKey]bridgedb.RelayWireMetric {
	out := make(map[metricKey]bridgedb.RelayWireMetric, len(metrics))
	for _, m := range metrics {
		k := metricKey{m.Pool, m.Group, m.Face}
		old, ok := out[k]
		if !ok || m.ObservedAtMS >= old.ObservedAtMS {
			out[k] = m
		}
	}
	return out
}

func Summarize(metrics []bridgedb.RelayWireMetric) []PoolSummary {
	byPool := map[string]*PoolSummary{}
	groups := map[string]map[string]bool{}
	for _, m := range latest(metrics) {
		pool := m.Pool
		if pool == "" {
			pool = "unknown"
		}
		p := byPool[pool]
		if p == nil {
			p = &PoolSummary{Pool: pool, Faces: map[string]uint64{}}
			byPool[pool] = p
			groups[pool] = map[string]bool{}
		}
		p.Faces[m.Face] += m.Bytes
		groups[pool][m.Group] = true
		if m.ObservedAtMS > p.ObservedAtMS {
			p.ObservedAtMS = m.ObservedAtMS
		}
	}
	out := make([]PoolSummary, 0, len(byPool))
	for pool, p := range byPool {
		p.Groups = len(groups[pool])
		out = append(out, *p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Pool < out[j].Pool })
	return out
}

const (
	Match         = "MATCH"
	Mismatch      = "MISMATCH"
	MissingStored = "MISSING_STORED"
	MissingLive   = "MISSING_LIVE"
	Reset         = "RESET"
	UnknownPool   = "UNKNOWN_POOL"
)

type Entry struct {
	Pool        string `json:"pool"`
	Group       string `json:"group"`
	Face        string `json:"face"`
	Status      string `json:"status"`
	Live        uint64 `json:"live"`
	Stored      uint64 `json:"stored"`
	LiveAtMS    int64  `json:"live_at_ms,omitempty"`
	StoredAtMS  int64  `json:"stored_at_ms,omitempty"`
	LiveEpoch   string `json:"live_epoch,omitempty"`
	StoredEpoch string `json:"stored_epoch,omitempty"`
}

// Report fails closed: OK is true only when at least one face was checked and
// every face matched. Missing, stale, reset, and unknown-pool rows are never
// folded into a pass.
type Report struct {
	OK            bool    `json:"ok"`
	Checked       int     `json:"checked"`
	Match         int     `json:"match"`
	Mismatch      int     `json:"mismatch"`
	MissingStored int     `json:"missing_stored"`
	MissingLive   int     `json:"missing_live"`
	Reset         int     `json:"reset"`
	UnknownPool   int     `json:"unknown_pool"`
	Entries       []Entry `json:"entries,omitempty"`
}

func Reconcile(live []Live, stored []bridgedb.RelayWireMetric) Report {
	var r Report
	cur := latest(stored)
	seen := map[metricKey]bool{}
	add := func(e Entry) {
		r.Checked++
		switch e.Status {
		case Match:
			r.Match++
		case Mismatch:
			r.Mismatch++
		case MissingStored:
			r.MissingStored++
		case MissingLive:
			r.MissingLive++
		case Reset:
			r.Reset++
		case UnknownPool:
			r.UnknownPool++
		}
		if e.Status != Match {
			r.Entries = append(r.Entries, e)
		}
	}
	for _, l := range live {
		faces := make([]string, 0, len(l.Faces))
		for f := range l.Faces {
			faces = append(faces, f)
		}
		sort.Strings(faces)
		for _, face := range faces {
			k := metricKey{l.Pool, l.Group, face}
			seen[k] = true
			e := Entry{Pool: l.Pool, Group: l.Group, Face: face, Live: l.Faces[face],
				LiveAtMS: l.observedAt(), LiveEpoch: l.Epoch}
			if l.Pool == "unknown" || l.Pool == "" {
				e.Status = UnknownPool
				add(e)
				continue
			}
			m, ok := cur[k]
			if !ok {
				e.Status = MissingStored
				add(e)
				continue
			}
			e.Stored, e.StoredAtMS, e.StoredEpoch = m.Bytes, m.ObservedAtMS, m.Epoch
			switch {
			case e.LiveEpoch != "" && e.StoredEpoch != "" && e.LiveEpoch != e.StoredEpoch:
				e.Status = Reset
			case e.StoredAtMS > e.LiveAtMS:
				if e.Live > e.Stored {
					e.Status = Mismatch
				} else {
					e.Status = Match // live snapshot is older; stored may only be larger
				}
			case e.StoredAtMS == e.LiveAtMS:
				if e.Live == e.Stored {
					e.Status = Match
				} else {
					e.Status = Mismatch
				}
			default:
				if e.Live >= e.Stored {
					e.Status = Match
				} else {
					e.Status = Mismatch
				}
			}
			add(e)
		}
	}
	for k, m := range cur {
		if seen[k] {
			continue
		}
		add(Entry{Pool: k.pool, Group: k.group, Face: k.face, Stored: m.Bytes,
			StoredAtMS: m.ObservedAtMS, StoredEpoch: m.Epoch, Status: MissingLive})
	}
	sort.Slice(r.Entries, func(i, j int) bool {
		a, b := r.Entries[i], r.Entries[j]
		if a.Pool != b.Pool {
			return a.Pool < b.Pool
		}
		if a.Group != b.Group {
			return a.Group < b.Group
		}
		return a.Face < b.Face
	})
	r.OK = r.Checked > 0 && r.Match == r.Checked
	return r
}

func (l Live) observedAt() int64 { return l.AtMS }
