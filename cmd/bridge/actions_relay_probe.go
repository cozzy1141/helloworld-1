package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/actionsdispatch"
)

// actionsRelayProbeReport is the production caller smoke for the relay
// judgement (checkpoint rebuild, successor, watchdog cancel, caps,
// 429 switch): one line, machine-checkable keywords, no side effects.
func actionsRelayProbeReport(now time.Time) string {
	cp := &actionsdispatch.Checkpoint{TaskID: "relay-probe", Phase: "green",
		Done: []string{"red frozen"}, Next: []string{"continue"},
		Attempt: 1, UpdatedAt: now}
	ctx, err := cp.RebuildContext("# task book")
	checkpointOK := err == nil && strings.Contains(ctx, "relay_checkpoint")
	successor := actionsdispatch.DecideRelay(actionsdispatch.RelayInput{
		TaskID: cp.TaskID, Attempt: 1, Signal: actionsdispatch.SignalEnvelopeMissing, Checkpoint: cp})
	attempt3 := actionsdispatch.DecideRelay(actionsdispatch.RelayInput{
		TaskID: cp.TaskID, Attempt: 3, Signal: actionsdispatch.SignalTimeout, Checkpoint: cp})
	empty := actionsdispatch.DecideRelay(actionsdispatch.RelayInput{
		TaskID: cp.TaskID, Attempt: 1, Signal: actionsdispatch.SignalCancelled})
	switch429 := actionsdispatch.DecideRelay(actionsdispatch.RelayInput{
		TaskID: cp.TaskID, Attempt: 1, Signal: actionsdispatch.SignalRateLimited,
		Checkpoint: cp, AlternateAccount: true})
	watchdog := actionsdispatch.DecideWatchdog(actionsdispatch.WatchdogInput{
		TaskID: cp.TaskID, Status: "in_progress", Now: now,
		LastCheckpointAt: now.Add(-time.Hour), Threshold: 30 * time.Minute})
	checks := []struct{ got, want string }{
		{successor.Action, "successor"},
		{watchdog.Action, "cancel_then_relay"},
		{attempt3.Action, "blocked_escalate"},
		{empty.Action, "blocked_escalate"},
		{switch429.Action, "switch_account_successor"},
	}
	ok := checkpointOK
	for _, c := range checks {
		ok = ok && c.got == c.want
	}
	checkpointState := "fail"
	if checkpointOK {
		checkpointState = "ok"
	}
	return fmt.Sprintf("actions-relay-probe relay_checkpoint=%s relay_successor_dispatch=%s relay_watchdog_cancel=%s attempt3=%s empty=%s switch429=%s ok=%t",
		checkpointState, successor.Action, watchdog.Action,
		attempt3.Action, empty.Action, switch429.Action, ok)
}
