package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/flakyledger"
	"github.com/stickland1101/bridge/internal/flakyrigor"
	"github.com/stickland1101/bridge/internal/kit"
	"github.com/stickland1101/bridge/internal/sessionguard"
)

// wiringCheck exercises the four small packages from a production entry
// point so they are not dead code: kit helpers, flaky ledger/rigor
// verdicts, and sessionguard redaction/WIP/watchdog decisions.
func wiringCheck(now time.Time) string {
	ledger := flakyledger.Ledger{Entries: map[string]flakyledger.Entry{
		"known-flake": {Name: "known-flake", ExpiresAt: now.Add(time.Hour)},
	}}
	parts := []string{
		"caller_wiring=ok",
		fmt.Sprintf("clamp=%d", kit.ClampInt(150, 0, 100)),
		"name=" + kit.FirstNonEmpty("", "bridge"),
		fmt.Sprintf("ledger_retry_green=%v", ledger.Verdict("known-flake", false, true, now)),
		fmt.Sprintf("ledger_unregistered=%v", ledger.Verdict("other", false, true, now)),
		"rigor=" + flakyrigor.Verdict([]bool{true, false, true}),
		fmt.Sprintf("sleep_lint=%v", flakyrigor.SleepLint("time.Sleep(1)")),
		"redacted=" + sessionguard.Redact("token=abc123"),
		fmt.Sprintf("wip_push=%v", sessionguard.ShouldWIPPush(3, 3, 0, 0)),
		fmt.Sprintf("watchdog=%v", sessionguard.WatchdogTimeout(120, 60)),
	}
	return strings.Join(parts, " ")
}

func runWiringCheck() {
	fmt.Println(wiringCheck(time.Now()))
}
