package bridgedb

import "github.com/stickland1101/bridge/internal/ownerfive"

// OwnerFiveProbe is the per-table true-row probe for gate #9: the
// table's deadline, last update, and evidence handle. The owner comes
// from OwnerTables, never from the probe.
type OwnerFiveProbe struct {
	DeadlineUnix int64
	UpdatedUnix  int64
	Handle       string
}

// JudgeOwnerTables (gate #9 caller) is the production caller of ownerfive for the five
// pipeline tables: named owners from OwnerTables plus caller probes.
// A table without a probe is judged missing, not zero.
func JudgeOwnerTables(nowUnix int64, probes map[string]OwnerFiveProbe) ownerfive.Result {
	var tables []string
	rows := map[string]ownerfive.Row{}
	for _, e := range OwnerTables() {
		tables = append(tables, e.Table)
		p, ok := probes[e.Table]
		if !ok {
			continue
		}
		row := ownerfive.Row{}
		row.Owner = e.Owner
		row.DeadlineUnix = p.DeadlineUnix
		row.UpdatedUnix = p.UpdatedUnix
		row.Handle = p.Handle
		rows[e.Table] = row
	}
	in := ownerfive.Input{}
	in.NowUnix = nowUnix
	in.Rows = rows
	return ownerfive.JudgeTables(tables, in)
}
