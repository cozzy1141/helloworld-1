package bridgedb

// TableOwner names the accountable writer/owner of one pipeline table
// (trunk gate #9: owner five tables). True-row collection on the new
// server counts these five tables; each must have a named owner, never
// a placeholder, so a missing/zero count has someone to answer for it.
type TableOwner struct {
	Table string
	Owner string
}

// gateRunsOwner is the trunk combination gate, writer of gate_runs.
const gateRunsOwner = "trunk-gate"

var ownerTables = []TableOwner{
	{Table: "changes", Owner: PipelineSourceOwner},
	{Table: "trains", Owner: PipelineSourceOwner},
	{Table: "train_changes", Owner: PipelineSourceOwner},
	{Table: "gate_runs", Owner: gateRunsOwner},
	{Table: "pipeline_events", Owner: PipelineSourceOwner},
}

// OwnerTables returns a copy of the five gate-9 tables with named owners.
func OwnerTables() []TableOwner {
	out := make([]TableOwner, len(ownerTables))
	copy(out, ownerTables)
	return out
}
