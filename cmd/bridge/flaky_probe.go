package main

import (
	"fmt"
	"time"

	"github.com/stickland1101/bridge/internal/flakyledger"
)

// flakyProbeReport is the production caller for flakyledger (ci-2):
// registered quarantine retry-green passes; unregistered or expired
// retry-green is red, never silent pass. L2 surface for
// `bridge flag-audit flaky-probe` on the deployed binary.
func flakyProbeReport() string {
	now := time.Now()
	led := flakyledger.Ledger{Entries: map[string]flakyledger.Entry{
		"registered": {Name: "registered", ExpiresAt: now.Add(24 * time.Hour)},
		"expired":    {Name: "expired", ExpiresAt: now.Add(-time.Hour)},
	}}
	word := func(ok bool) string {
		if ok {
			return "pass"
		}
		return "red"
	}
	return fmt.Sprintf("flaky-probe registered_retry=%s unregistered_retry=%s expired_retry=%s first_pass=%s ledger=flakyledger",
		word(led.Verdict("registered", false, true, now)),
		word(led.Verdict("unregistered", false, true, now)),
		word(led.Verdict("expired", false, true, now)),
		word(led.Verdict("unregistered", true, false, now)))
}
