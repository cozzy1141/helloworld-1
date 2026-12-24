package lanelledger

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// Task SLA windows. Source: PLAN §0 防丢弃 P1 明文 — settled/merged 停长
// 2h 必须推进到下一态;queued 按 priority 停长:P0 4h / P1 24h / P2 7d,
// 无 priority 默认 P1。deadline 锚定状态进入时间(见 taskSLADeadline),
// 同态重投影不推后(bridgedb.RecordTaskObservation 守卫)。
const (
	taskSLASettledMerged = 2 * time.Hour
	taskSLAQueuedP0      = 4 * time.Hour
	taskSLAQueuedP1      = 24 * time.Hour
	taskSLAQueuedP2      = 7 * 24 * time.Hour
)

// taskPriority reads lane metadata priority ("P0"/"P1"/"P2", also numeric
// 0/1/2 from ticket mirrors). Unknown/absent is P1, never zero-SLA.
func taskPriority(lane Lane) string {
	switch v := lane.Metadata["priority"].(type) {
	case string:
		switch strings.ToUpper(strings.TrimSpace(v)) {
		case "P0", "0":
			return "P0"
		case "P2", "2":
			return "P2"
		default:
			return "P1"
		}
	case float64:
		switch int(v) {
		case 0:
			return "P0"
		case 2:
			return "P2"
		default:
			return "P1"
		}
	case int:
		switch v {
		case 0:
			return "P0"
		case 2:
			return "P2"
		default:
			return "P1"
		}
	case int64:
		switch v {
		case 0:
			return "P0"
		case 2:
			return "P2"
		default:
			return "P1"
		}
	}
	return "P1"
}

// taskSLADeadline derives the停长 deadline for one projected state, anchored
// at state-entry time (settled_at / queued_at / created), never at tick
// time, so re-projection is idempotent. States without a PLAN window
// (claimed/running/deployed/canary/done) return 0 and keep any deadline
// installed by an earlier state.
func taskSLADeadline(state string, lane Lane, created, updated int64) int64 {
	switch state {
	case bridgedb.TaskStateSettled:
		anchor := firstPositive(lane.SettledAt, lane.FinishedAt, updated, created)
		return anchor + taskSLASettledMerged.Milliseconds()
	case bridgedb.TaskStateMerged:
		anchor := firstPositive(lane.UpdatedAt, lane.SettledAt, updated, created)
		return anchor + taskSLASettledMerged.Milliseconds()
	case bridgedb.TaskStateQueued:
		anchor := firstPositive(lane.QueuedAt, lane.CreatedAt, created)
		switch taskPriority(lane) {
		case "P0":
			return anchor + taskSLAQueuedP0.Milliseconds()
		case "P2":
			return anchor + taskSLAQueuedP2.Milliseconds()
		default:
			return anchor + taskSLAQueuedP1.Milliseconds()
		}
	}
	return 0
}

// materializeTasks projects reconciled lane truth into the DB-backed task
// state machine (tasks/task_events). It is the owner-side shadow real-row
// writer: the task tables become the queryable projection while tasks.jsonl
// remains the executor's legacy log (demotable to background/attachment via
// the task executor_role/executor_demoted_to fields). Re-running the same tick
// is idempotent and never fabricates merge/deploy/canary decisions.
//
// The owner tick first reaps expired claims (防丢弃 P1-3: claim 回收不靠
// CLI 手工 reap), then projects lanes; a still-running lane whose claim
// expired is re-claimed by its observation in the same tick. The reap
// count is returned for the reconcile result; reap errors are reported,
// never swallowed.
func (l *Ledger) materializeTasks(ctx context.Context, opts ReconcileOptions, lanes []Lane) (reaped int, errs []string) {
	addErr := func(format string, args ...any) {
		errs = append(errs, "materialize tasks "+fmt.Sprintf(format, args...))
	}
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	nowMS := now.UnixMilli()
	if rows, err := l.store.ReapExpiredTaskClaims(ctx); err != nil {
		addErr("reap expired claims: %v", err)
	} else {
		reaped = len(rows)
	}
	for _, lane := range lanes {
		taskID := strings.TrimSpace(lane.LaneID)
		if taskID == "" {
			continue
		}
		state := bridgedb.TaskStateFromLane(CanonicalState(lane.State))
		if state == "" {
			continue
		}
		created := firstPositive(lane.CreatedAt, lane.QueuedAt, lane.DispatchedAt, nowMS)
		updated := firstPositive(lane.UpdatedAt, lane.LastProgressAt, lane.HeartbeatAt, lane.FinishedAt, lane.SettledAt, created)
		if updated < created {
			updated = created
		}
		title := firstNonEmptyTaskText(lane.Marker, lane.Branch, lane.ExternalID, lane.TaskClass, lane.LaneID)
		task := bridgedb.Task{
			TaskID: taskID, TraceID: taskID, LaneID: lane.LaneID,
			Source: bridgedb.TaskSourceOwner, State: state,
			Title: title, Repo: lane.Repo, Branch: lane.Branch, Marker: lane.Marker, HeadSHA: lane.Head,
			CreatedAt: created, UpdatedAt: updated,
			SessionID:     lane.SessionID,
			SLADeadlineAt: taskSLADeadline(state, lane, created, updated),
			MetadataJSON:  taskMetadata(lane),
		}
		if state != bridgedb.TaskStateQueued {
			task.StartedAt = created
		}
		if _, err := l.store.RecordTaskObservation(ctx, bridgedb.TaskObservation{
			Task: task, NowMS: nowMS, ClaimOwner: "reconciler-owner",
		}); err != nil {
			addErr("lane %s: %v", lane.LaneID, err)
		}
	}
	rec, err := l.store.ReconcileTasks(ctx)
	if err != nil {
		addErr("reconcile: %v", err)
		return reaped, errs
	}
	if !rec.OK {
		addErr("reconcile tasks=%d events=%d active_claims=%d expired=%d sla_overdue=%d running_without_claim=%d missing_events=%d state_mismatches=%d orphan_events=%d missing_lane_tasks=%d lane_mismatches=%d invalid_states=%d",
			rec.Tasks, rec.Events, rec.ActiveClaims, len(rec.ExpiredClaims), len(rec.SLAOverdue),
			len(rec.RunningWithoutClaim), len(rec.MissingTaskEvents), len(rec.StateMismatches),
			len(rec.OrphanEvents), len(rec.MissingLaneTasks), len(rec.LaneStateMismatches), len(rec.InvalidStates))
	}
	return reaped, errs
}

func firstNonEmptyTaskText(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return truncate(s, 512)
		}
	}
	return ""
}

func taskMetadata(lane Lane) string {
	m := map[string]any{}
	put := func(k, v string) {
		if v = strings.TrimSpace(v); v != "" {
			m[k] = truncate(v, 512)
		}
	}
	put("dispatch_id", lane.DispatchID)
	put("ticket_id", lane.TicketID)
	put("session_id", lane.SessionID)
	put("model", lane.Model)
	put("task_class", lane.TaskClass)
	put("failure_class", lane.FailureClass)
	if _, ok := lane.Metadata["priority"]; ok {
		m["priority"] = taskPriority(lane)
	}
	b, err := json.Marshal(m)
	if err != nil || len(b) == 0 {
		return "{}"
	}
	return string(b)
}
