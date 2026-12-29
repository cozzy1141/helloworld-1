package bridgedb

// TableOwner names the accountable writer/owner of one pipeline table
// (trunk gate #9: owner five tables). True-row collection on the new
// server counts these five tables; each must have a named owner, never
// a placeholder, so a missing/zero count has someone to answer for it.
type TableOwner struct {
	Table string
	Owner string
}

// OwnerTables returns the five gate-9 tables with their named owners.
// changes/trains/train_changes/pipeline_events are written by the
// reconciler-owner (PipelineSourceOwner); gate_runs by the trunk
// combination gate.
func OwnerTables() []TableOwner {
	return []TableOwner{
		{Table: "changes", Owner: PipelineSourceOwner},
		{Table: "trains", Owner: PipelineSourceOwner},
		{Table: "train_changes", Owner: PipelineSourceOwner},
		{Table: "gate_runs", Owner: "trunk-gate"},
		{Table: "pipeline_events", Owner: PipelineSourceOwner},
	}
}
