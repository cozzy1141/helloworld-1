package sched

import (
	"bytes"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/logx"
)

func TestAdapterArgvRecognizesPackagedAndInterpreterAdapters(t *testing.T) {
	for _, tc := range []struct {
		name string
		argv []string
	}{
		{"packaged pi cjs", []string{"node", "/work/pi-acp-pkg.cjs"}},
		{"packaged pi cjs with node flags", []string{"node", "--no-warnings", "/work/pi-acp-pkg.cjs"}},
		{"codex acp node entry", []string{"node", "/work/codexacp/node_modules/@agentclientprotocol/codex-acp/dist/index.js"}},
		{"codex acp with loader flag", []string{"node", "--experimental-strip-types", "/work/codexacp/node_modules/@agentclientprotocol/codex-acp/dist/index.js"}},
		{"antigravity par via python flags", []string{"python3", "-u", "/work/antigravity/agy_acp_server.par"}},
		{"env wrapped node adapter", []string{"env", "FOO=1", "node", "--no-warnings", "/work/pi-acp-pkg.cjs"}},
		{"codebuddy native", []string{"/work/codebuddy/node_modules/.bin/codebuddy"}},
		{"command-code native", []string{"/work/commandcode/node_modules/.bin/command-code"}},
		{"antigravity par", []string{"/work/antigravity/agy_acp_server.par"}},
	} {
		if !isAdapterArgv(tc.argv) {
			t.Errorf("%s: isAdapterArgv(%q) = false, want true", tc.name, tc.argv)
		}
	}
	if isAdapterArgv([]string{"/home/collin/.codeg/npm-global/lib/node_modules/claude-agent-acp/node_modules/.bin/claude"}) {
		t.Fatal("claude CLI must not be counted as adapter")
	}
	if isAdapterArgv([]string{"node", "/work/arbitrary.js"}) {
		t.Fatal("unrelated node script must not be counted as adapter")
	}
}

func TestAdmissionMissingAdapterDetailIsNoDataAndPreservesLedger(t *testing.T) {
	t0 := time.Unix(1_800_000_000, 0)
	p := plateauTestPolicy()
	var buf bytes.Buffer
	l := NewAdmissionLedger("", p)
	l.Logger = logx.New(&buf, slog.LevelDebug)
	good := LocalUsage{MemAvailMB: 1200, ScanFilter: "全机（测试）", AdapterCount: 1,
		Adapters: []AdapterProc{{PID: 4242, StartTicks: 7, AgeS: 20, RSSMB: 90}}}
	if snap := l.Refresh(good, t0); snap.TotalMB != 90 || snap.Adapters != 1 {
		t.Fatalf("good sample ledger mismatch: %+v", snap)
	}
	missing := LocalUsage{MemAvailMB: 1200, ScanFilter: "全机（测试）", AdapterCount: 2, Adapters: nil}
	st := l.Status(missing, 0, t0.Add(5*time.Second))
	if st.AdaptersStatus != "no_data" {
		t.Fatalf("missing adapter detail must be no_data, got status=%q err=%q (%+v)", st.AdaptersStatus, st.AdaptersErr, st)
	}
	if !strings.Contains(st.AdaptersErr, "detail") || !strings.Contains(st.SampleErr, "detail") {
		t.Fatalf("no_data must explain missing detail: adapters_err=%q sample_err=%q", st.AdaptersErr, st.SampleErr)
	}
	if st.Adapters != 1 || st.LedgerMB <= 0 {
		t.Fatalf("previous ledger point must be preserved, not zeroed: %+v", st)
	}
	fresh := NewAdmissionLedger("", p)
	fresh.Logger = logx.New(&bytes.Buffer{}, slog.LevelDebug)
	fst := fresh.Status(missing, 0, t0)
	if fst.AdaptersStatus != "no_data" || fst.SampleErr == "" {
		t.Fatalf("aggregate-only scan must fail loud: %+v", fst)
	}
	if fresh.snapshotLocked(t0, true).Adapters != 0 {
		t.Fatal("test setup: fresh ledger should have no points")
	}
}

func TestAdmissionAggregateAdapterMBWithoutDetailIsNoData(t *testing.T) {
	t0 := time.Unix(1_800_000_000, 0)
	l := NewAdmissionLedger("", plateauTestPolicy())
	l.Logger = logx.New(&bytes.Buffer{}, slog.LevelDebug)
	usage := LocalUsage{MemAvailMB: 1200, ScanFilter: "全机（测试）", AdapterMB: 80, AdapterCount: 0}
	st := l.Status(usage, 0, t0)
	if st.AdaptersStatus != "no_data" || !strings.Contains(st.AdaptersErr, "detail") {
		t.Fatalf("aggregate-only adapter MB must fail loud: %+v", st)
	}
}

func TestCalibrationSameStateDedupAndStateChange(t *testing.T) {
	p := plateauTestPolicy()
	var buf bytes.Buffer
	l := NewAdmissionLedger("", p)
	l.Logger = logx.New(&buf, slog.LevelDebug)
	now := time.Unix(1_800_000_000, 0)
	usage := ledgerUsage(2000, AdapterProc{PID: 1, StartTicks: 1, AgeS: 10, RSSMB: 90})
	for i := 0; i < 100; i++ {
		st := l.Status(usage, 150, now.Add(time.Duration(i)*15*time.Second))
		if st.LedgerMB != 90 || st.Adapters != 1 || st.AdaptersStatus != "ok" {
			t.Fatalf("round %d ledger/status mismatch: %+v", i, st)
		}
	}
	got := strings.Count(buf.String(), `"event":"sched_admission_calibrate"`)
	if got > 2 {
		t.Fatalf("same-state 100 calibrations emitted %d lines, want <=2:\n%s", got, buf.String())
	}
	if got < 1 || !strings.Contains(buf.String(), `"suppressed":`) {
		t.Fatalf("same-state suppression must keep first + summary with count: %s", buf.String())
	}
	changed := ledgerUsage(2000,
		AdapterProc{PID: 1, StartTicks: 1, AgeS: 10, RSSMB: 90},
		AdapterProc{PID: 2, StartTicks: 2, AgeS: 20, RSSMB: 80})
	l.Status(changed, 150, now.Add(100*15*time.Second))
	after := strings.Count(buf.String(), `"event":"sched_admission_calibrate"`)
	if after <= got {
		t.Fatalf("state change must emit a full calibration line: before=%d after=%d", got, after)
	}
	if !strings.Contains(buf.String(), `"adapters":2`) {
		t.Fatalf("state change line must carry new state: %s", buf.String())
	}
}

func TestCalibrationZeroNowStillThrottles(t *testing.T) {
	p := plateauTestPolicy()
	var buf bytes.Buffer
	l := NewAdmissionLedger("", p)
	l.Logger = logx.New(&buf, slog.LevelDebug)
	now := time.Unix(1_800_000_000, 0)
	l.Now = func() time.Time { return now }
	usage := ledgerUsage(2000, AdapterProc{PID: 1, StartTicks: 1, AgeS: 10, RSSMB: 90})
	for i := 0; i < 3; i++ {
		l.Refresh(usage, time.Time{})
	}
	if got := strings.Count(buf.String(), `"event":"sched_admission_calibrate"`); got != 1 {
		t.Fatalf("zero-valued now must still throttle to one calibration, got %d:\n%s", got, buf.String())
	}
}

func TestBridgeShimHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_BRIDGE_SHIM_HELPER") != "1" {
		return
	}
	for {
		time.Sleep(time.Hour)
	}
}

func TestScanCountsBridgeShimDetail(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("uses /proc and a bridge-named process")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "bridge")
	if err := os.Symlink(exe, link); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(link, "-test.run=^TestBridgeShimHelperProcess$", "shim")
	cmd.Env = append(os.Environ(), "GO_WANT_BRIDGE_SHIM_HELPER=1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	deadline := time.Now().Add(2 * time.Second)
	for {
		u := SnapshotLocalAllProcs("")
		found := false
		nonShim := 0
		for _, a := range u.Adapters {
			if a.Shim {
				if a.PID == cmd.Process.Pid {
					found = true
					if a.RSSMB <= 0 || u.AdapterMB <= 0 {
						t.Fatalf("shim detail must carry RSS: proc=%+v usage_mb=%d", a, u.AdapterMB)
					}
				}
				continue
			}
			nonShim++
		}
		if found {
			if u.AdapterCount != nonShim {
				t.Fatalf("shim must not inflate AdapterCount: count=%d non_shim_detail=%d", u.AdapterCount, nonShim)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("bridge shim pid %d not found in adapter detail: %+v", cmd.Process.Pid, u.Adapters)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestAdmissionShimDetailCountsTowardLedger(t *testing.T) {
	t0 := time.Unix(1_800_000_000, 0)
	l := NewAdmissionLedger("", plateauTestPolicy())
	l.Logger = logx.New(&bytes.Buffer{}, slog.LevelDebug)
	usage := LocalUsage{MemAvailMB: 1200, ScanFilter: "全机（测试）", AdapterMB: 80,
		Adapters: []AdapterProc{{PID: 9001, StartTicks: 3, AgeS: 600, RSSMB: 80, Shim: true}}}
	snap := l.Refresh(usage, t0)
	if snap.Adapters != 0 || snap.Shims != 1 || snap.PlateauN != 0 || snap.ShimMB != 80 || snap.TotalMB != 80 {
		t.Fatalf("shim must be a non-zero non-plateau ledger point: %+v", snap)
	}
	st := l.Status(usage, 0, t0.Add(time.Second))
	if st.AdaptersStatus != "ok" || st.LedgerMB != 80 || st.Shims != 1 || st.ShimMB != 80 || st.PlateauAdapters != 0 {
		t.Fatalf("shim-only source must stay ok with non-zero ledger: %+v", st)
	}
}

func TestCalibrationErrorSummaryNotSwallowed(t *testing.T) {
	p := plateauTestPolicy()
	var buf bytes.Buffer
	l := NewAdmissionLedger("", p)
	l.Logger = logx.New(&buf, slog.LevelDebug)
	now := time.Unix(1_800_000_000, 0)
	broken := ledgerUsage(2000, AdapterProc{PID: 1, StartTicks: 1, AgeS: 16})
	broken.ScanFailed = true
	broken.ScanErr = "read /proc: permission denied"
	for i := 0; i < 100; i++ {
		l.Status(broken, 150, now.Add(time.Duration(i)*p.calibrateEvery()))
	}
	if !strings.Contains(buf.String(), `"source_err":"read /proc: permission denied"`) {
		t.Fatalf("first error line lost original error: %s", buf.String())
	}
	if got := strings.Count(buf.String(), `"source_status":"error"`); got > 2 {
		t.Fatalf("same error repeated 100 times emitted %d lines, want <=2", got)
	}
	before := strings.Count(buf.String(), `"event":"sched_admission_calibrate"`)
	good := ledgerUsage(2000, AdapterProc{PID: 1, StartTicks: 1, AgeS: 10, RSSMB: 90})
	l.Status(good, 150, now.Add(101*p.calibrateEvery()))
	if after := strings.Count(buf.String(), `"event":"sched_admission_calibrate"`); after <= before {
		t.Fatalf("recovery must emit a full line: before=%d after=%d", before, after)
	}
}
