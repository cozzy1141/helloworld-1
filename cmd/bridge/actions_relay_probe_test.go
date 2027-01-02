package main

import (
	"io"
	"os"
	"strings"
	"testing"
)

// Scenario table (frozen S1-S8, change_kind=resilience,
// integration+chaos+regression): probe slice covers S1 checkpoint
// rebuild keywords, S2 attempt3/empty-checkpoint blocked, S3 watchdog
// cancel_then_relay, S4 flag-audit wiring, S5 429 switch-account.
// S6/S7/S8 dash presentation is the PR#10 dash slice + successor true row.
func TestCmdFlagAuditActionsRelayProbeBranch(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdout
	os.Stdout = w
	cmdFlagAudit([]string{"actions-relay-probe"})
	os.Stdout = old
	_ = w.Close()
	out, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"flag-audit",
		"actions-relay-probe",
		"relay_checkpoint=ok",
		"relay_successor_dispatch=successor",
		"relay_watchdog_cancel=cancel_then_relay",
		"attempt3=blocked_escalate",
		"empty=blocked_escalate",
		"switch429=switch_account_successor",
		"ok=true",
	} {
		if !strings.Contains(string(out), want) {
			t.Fatalf("cmdFlagAudit actions-relay-probe missing %q in %q", want, out)
		}
	}
}
