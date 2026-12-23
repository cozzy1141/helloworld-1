package relayctl

import (
	"strconv"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// OwnerSnapshot projects only the public, typed fields into the owner. It
// never copies raw diagnostics, peer addresses, PID, or credential material.
func OwnerSnapshot(st *StatusFile, observedAtMS int64) bridgedb.RelaySnapshot {
	out := bridgedb.RelaySnapshot{ObservedAtMS: observedAtMS,
		Groups: make([]bridgedb.ObservedRelayGroup, 0, len(st.Groups))}
	for _, g := range st.Groups {
		port, _ := strconv.Atoi(g.ID) // invalid IDs are rejected by the owner
		out.Groups = append(out.Groups, bridgedb.ObservedRelayGroup{
			Port: port, Enabled: g.Enabled, Agents: g.Agents, Members: g.Members, Backends: g.Backends,
		})
		if w, ok := relayWireForGroup(g, port); ok {
			out.Wire = append(out.Wire, w)
		}
	}
	return out
}

// StatusFromOwner converts the projection for existing dashboard consumers.
// The source heartbeat, not the time at which the panel read the socket,
// supplies the observation timestamp (even for a zero-group observation).
func StatusFromOwner(in bridgedb.RelayObservation) *StatusFile {
	out := &StatusFile{Version: Version, Updated: in.ObservedAtMS / 1000, Groups: make([]GroupStatus, 0, len(in.Groups))}
	for _, g := range in.Groups {
		id := strconv.Itoa(g.Port)
		out.Groups = append(out.Groups, GroupStatus{
			ID: id, Enabled: g.Enabled, Agents: g.Agents,
			Members: g.Members, Backends: g.Backends, Updated: out.Updated,
		})
	}
	return out
}

// relayWireForGroup converts one group's counter snapshot for settlement.
// Frames and error counters are deliberately excluded: they are not bytes.
func relayWireForGroup(g GroupStatus, port int) (bridgedb.RelayWire, bool) {
	if g.Wire == nil || port <= 0 {
		return bridgedb.RelayWire{}, false
	}
	return bridgedb.RelayWire{
		Port: port, Pool: g.Wire.Pool, Mode: g.Wire.Mode, Epoch: g.Wire.Epoch,
		Faces: g.Wire.ByteFaces(),
	}, true
}

// relayWires is the full settlement input of a status file.
func relayWires(st *StatusFile) []bridgedb.RelayWire {
	if st == nil {
		return nil
	}
	out := make([]bridgedb.RelayWire, 0, len(st.Groups))
	for _, g := range st.Groups {
		port, err := strconv.Atoi(g.ID)
		if err != nil {
			continue
		}
		if w, ok := relayWireForGroup(g, port); ok {
			out = append(out, w)
		}
	}
	return out
}
