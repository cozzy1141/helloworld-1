// Package branchlifecycle owns the closed branch event vocabulary shared by
// the SLA policy and the shadow branch_events table.
package branchlifecycle

const (
	EventCreate    = "create"
	EventMerged    = "merged"
	EventDocsFiled = "docs-filed"
	EventDelete    = "delete"
	EventRecreate  = "recreate"
)

// ValidEventKind reports whether kind is one of the closed event set.
func ValidEventKind(kind string) bool {
	switch kind {
	case EventCreate, EventMerged, EventDocsFiled, EventDelete, EventRecreate:
		return true
	}
	return false
}
