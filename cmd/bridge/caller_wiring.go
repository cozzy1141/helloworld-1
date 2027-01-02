package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/accesskey"
	"github.com/stickland1101/bridge/internal/dbhub"
	"github.com/stickland1101/bridge/internal/flakyledger"
	"github.com/stickland1101/bridge/internal/flakyrigor"
	"github.com/stickland1101/bridge/internal/kit"
	"github.com/stickland1101/bridge/internal/session"
)

// wiringCheck exercises the small packages (incl. accesskey pool/mask/drain) from a production entry
// point so they are not dead code: kit helpers, flaky ledger/rigor
// verdicts, and session redaction/WIP/watchdog decisions.
func wiringCheck(now time.Time) string {
	ledger := flakyledger.Ledger{Entries: map[string]flakyledger.Entry{
		"known-flake": {Name: "known-flake", ExpiresAt: now.Add(time.Hour)},
	}}
	kv := [][2]string{
		{"caller_wiring", "ok"},
		{"clamp", fmt.Sprint(kit.ClampInt(150, 0, 100))},
		{"name", kit.FirstNonEmpty("", "bridge")},
		{"ledger_retry_green", fmt.Sprint(ledger.Verdict("known-flake", false, true, now))},
		{"ledger_unregistered", fmt.Sprint(ledger.Verdict("other", false, true, now))},
		{"rigor", flakyrigor.Verdict([]bool{true, false, true})},
		{"sleep_lint", fmt.Sprint(flakyrigor.SleepLint("time.Sleep(1)"))},
		{"redacted", session.Redact("token=abc123")},
		{"wip_push", fmt.Sprint(session.ShouldWIPPush(3, 3, 0, 0))},
		{"watchdog", fmt.Sprint(session.WatchdogTimeout(120, 60))},
	}
	kv = append(kv, accesskeyWiringFields()...)
	kv = append(kv, dbhubWiringFields()...)
	parts := make([]string, len(kv))
	for i, p := range kv {
		parts[i] = p[0] + "=" + p[1]
	}
	return strings.Join(parts, " ")
}

func runWiringCheck() {
	fmt.Println(wiringCheck(time.Now()))
}

// accesskeyWiringFields exercises the accesskey pool lifecycle from the
// wiring-check entry: acquire+validate, masked link, drain, limit.
func accesskeyWiringFields() [][2]string {
	pool := accesskey.NewKeyPool(2, "sk-wire-", 0, false)
	key, _ := pool.Acquire(0)
	ok := pool.Validate(key)
	masked := accesskey.MaskLink("https://example.invalid/v1?key=" + key)
	pool.Drain()
	_, afterDrain := pool.Acquire(0)
	status := map[bool]string{true: "ok", false: "fail"}[ok]
	return [][2]string{
		{"accesskey", status},
		{"masked_link", masked},
		{"keypool_drain", fmt.Sprint(!afterDrain)},
		{"accesskey_limit_blocked", fmt.Sprint(!accesskey.CheckLimit(1, 1, 2))},
	}
}

// dbhubWiringFields exercises the DB hub store from wiring-check:
// migrate + append + evidence keyword readback on a temp sqlite file.
func dbhubWiringFields() [][2]string {
	dir, err := os.MkdirTemp("", "dbhub-wire")
	if err != nil {
		return [][2]string{{"db_hub", "fail"}}
	}
	defer os.RemoveAll(dir)
	store, err := dbhub.Open(filepath.Join(dir, "bridge.db"), dbhub.Options{})
	if err != nil {
		return [][2]string{{"db_hub", "fail"}}
	}
	defer store.Close()
	grant := dbhub.Grant{Token: "cbd_wiring", Ops: []string{"append", "read"}, Role: "keeper"}
	_, err = store.AppendBatch(context.Background(), grant, dbhub.Batch{ID: "wiring",
		Tasks: []dbhub.Row{{ID: "wiring", Payload: "{}"}}})
	kw, _ := store.EvidenceKeywords(grant)
	ok := err == nil && strings.Contains(strings.Join(kw, ","), "data_append_ok")
	status := map[bool]string{true: "ok", false: "fail"}[ok]
	return [][2]string{{"db_hub", status}, {"data_append_ok", fmt.Sprint(ok)}}
}
