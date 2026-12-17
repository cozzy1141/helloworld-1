package sched

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/logx"
)

// DASH-SCHED-ADMISSION regression: deployed agents launch adapters through
// node (pi-acp-pkg.cjs / codex-acp dist/index.js) or native package binaries
// (codebuddy, command-code, agy_acp_server.par). Only recognizing bare
// pi-acp/claude-agent-acp made the ledger report adapters=0 / ledger_mb=0 for
// live host adapters.
func TestAdapterArgvRecognizesPackagedPiAndNativeAdapters(t *testing.T) {
	for _, tc := range []struct {
		name string
		argv []string
	}{
		{"packaged pi cjs", []string{"node", "/work/pi-acp-pkg.cjs"}},
		{"codex acp node entry", []string{"node", "/work/codexacp/node_modules/@agentclientprotocol/codex-acp/dist/index.js"}},
		{"codebuddy native", []string{"/work/codebuddy/node_modules/.bin/codebuddy"}},
		{"command-code native", []string{"/work/commandcode/node_modules/.bin/command-code"}},
		{"antigravity par", []string{"/work/antigravity/agy_acp_server.par"}},
	} {
		if !isAdapterArgv(tc.argv) {
			t.Errorf("%s: isAdapterArgv(%q) = false, want true", tc.name, tc.argv)
		}
	}
	// CLI binaries must stay classified as CLI even when their install path
	// contains an adapter package name.
	claudeCLI := []string{"/home/collin/.codeg/npm-global/lib/node_modules/claude-agent-acp/node_modules/.bin/claude"}
	if isAdapterArgv(claudeCLI) {
		t.Fatalf("claude CLI must not be counted as adapter: %q", claudeCLI)
	}
	if isAdapterArgv([]string{"node", "/work/arbitrary.js"}) {
		t.Fatal("unrelated node script must not be counted as adapter")
	}
}

// DASH-SCHED-ADMISSION regression: when a scan reports aggregate adapter count
// but no per-process detail, the ledger cannot derive age/RSS. It must fail
// loud as no_data instead of claiming source_status=ok with adapters=0 /
// ledger_mb=0, and must preserve previously observed ledger points.
func TestAdmissionMissingAdapterDetailIsNoDataAndPreservesLedger(t *testing.T) {
	t0 := time.Unix(1_800_000_000, 0)
	p := DefaultPolicy().plateau()
	var buf bytes.Buffer
	l := NewAdmissionLedger("", p)
	l.Logger = logx.New(&buf, slog.LevelDebug)

	good := LocalUsage{
		MemAvailMB:   1200,
		ScanFilter:   "全机（测试）",
		AdapterCount: 1,
		Adapters: []AdapterProc{
			{PID: 4242, StartTicks: 7, AgeS: 20, RSSMB: 90},
		},
	}
	if snap := l.Refresh(good, t0); snap.TotalMB != 90 || snap.Adapters != 1 {
		t.Fatalf("good sample ledger mismatch: %+v", snap)
	}

	missing := LocalUsage{
		MemAvailMB:   1200,
		ScanFilter:   "全机（测试）",
		AdapterCount: 2,
		Adapters:     nil,
	}
	st := l.Status(missing, 0, t0.Add(5*time.Second))
	if st.AdaptersStatus != "no_data" {
		t.Fatalf("missing adapter detail must be no_data, got status=%q err=%q (%+v)",
			st.AdaptersStatus, st.AdaptersErr, st)
	}
	if !strings.Contains(st.AdaptersErr, "detail") || !strings.Contains(st.SampleErr, "detail") {
		t.Fatalf("no_data must explain missing detail: adapters_err=%q sample_err=%q",
			st.AdaptersErr, st.SampleErr)
	}
	if st.Adapters != 1 || st.LedgerMB <= 0 {
		t.Fatalf("previous ledger point must be preserved, not zeroed: %+v", st)
	}

	// A fresh ledger with only aggregate count must not present ok/0.
	fresh := NewAdmissionLedger("", p)
	fresh.Logger = logx.New(&bytes.Buffer{}, slog.LevelDebug)
	fst := fresh.Status(missing, 0, t0)
	if fst.AdaptersStatus != "no_data" || !strings.Contains(fst.AdaptersErr, "detail") {
		t.Fatalf("aggregate-only scan must fail loud: %+v", fst)
	}
	if fresh.snapshotLocked(t0, true).Adapters != 0 {
		t.Fatal("test setup: fresh ledger should have no points")
	}
}
