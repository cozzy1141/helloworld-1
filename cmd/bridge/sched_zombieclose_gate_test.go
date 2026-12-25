package main

// ack 门 + 审计 run 记录测试：调度接线（systemd timer / cron）默认 dry-run，
// apply 必须带显式 ack（-apply-ack 或 BRIDGE_ZOMBIE_CLOSE_APPLY_ACK，仿
// disk-retention apply-ack 范式）；ack 缺失/未知值一律降级 dry-run
// fail-closed，绝不因为接线误改而直接 apply。每次运行（含构造 codeg
// 客户端失败）都追加一行审计 run 记录：ts/mode/apply_gate/candidates/
// closed/skipped+reasons/rc。

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const zombieGateToken = "zombie-gate-test-token"
const zombieGateAck = "keeper-reviewed-zombie-dryrun"

// setupZombieGateFixture 起 fake codeg（1 个停长 36h 无活连接的僵尸）并
// 把 HOME/CODEG_* 指向隔离目录；返回 home 与 fake。
func setupZombieGateFixture(t *testing.T) (string, *fakeCodegZombieServer) {
	t.Helper()
	home := t.TempDir()
	old := time.Now().Add(-36 * time.Hour).UTC().Format(time.RFC3339Nano)
	fake := &fakeCodegZombieServer{
		token: zombieGateToken,
		convs: []map[string]any{{
			"id": float64(7001), "folder_id": 74, "title": "zombie gate fixture",
			"agent_type": "custom:pi-remote", "status": "in_progress",
			"git_branch": "fix/fixture", "external_id": "fixture-ext-7001",
			"created_at": old, "updated_at": old,
		}},
		connections: []map[string]any{},
		snapshots:   map[string]map[string]any{},
	}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	writeOldTranscript(t, home, "pi-remote", "fixture-ext-7001", 36*time.Hour, `{"k":"header"}`+"\n")
	t.Setenv("HOME", home)
	t.Setenv("CODEG_TOKEN", zombieGateToken)
	t.Setenv("CODEG_HOST", "127.0.0.1")
	t.Setenv("CODEG_PORT", strings.TrimPrefix(srv.URL, "http://127.0.0.1:"))
	t.Setenv("CODEG_ACP_TRANSCRIPTS", "")
	t.Setenv("BRIDGE_STATE_DIR", filepath.Join(home, ".local", "state", "bridge"))
	t.Setenv("BRIDGE_ZOMBIE_CLOSE_APPLY_ACK", "")
	t.Setenv("BRIDGE_ZOMBIE_CLOSE_AUDIT_PATH", "")
	return home, fake
}

func readZombieAuditRun(t *testing.T, path string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("audit run record missing at %s: %v", path, err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 1 {
		t.Fatalf("audit lines = %d, want exactly 1 run record: %s", len(lines), raw)
	}
	var rec map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &rec); err != nil {
		t.Fatalf("audit line not JSON: %v\n%s", err, lines[0])
	}
	return rec
}

func runZombieGate(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	full := append([]string{"-allow-short-window", "-sample-window", "10ms"}, args...)
	code := runZombieClose(full, &stdout, &stderr, time.Now())
	return code, stdout.String(), stderr.String()
}

func TestZombieCloseApplyWithoutAckStaysDryRun(t *testing.T) {
	home, fake := setupZombieGateFixture(t)
	// 审计路径 env 覆盖（默认在 ~/.local/state/bridge/ 下）。
	auditPath := filepath.Join(home, "custom-audit", "zombie.jsonl")
	t.Setenv("BRIDGE_ZOMBIE_CLOSE_AUDIT_PATH", auditPath)

	code, out, _ := runZombieGate(t, "-apply")
	if code != 0 {
		t.Fatalf("rc = %d, want 0 (downgrade to dry-run, not failure)\nout=%s", code, out)
	}
	fake.mu.Lock()
	updates := len(fake.updates)
	status := fake.convs[0]["status"]
	fake.mu.Unlock()
	if updates != 0 || status != "in_progress" {
		t.Fatalf("apply without ack mutated state: updates=%d status=%v", updates, status)
	}
	rec := readZombieAuditRun(t, auditPath)
	if rec["mode"] != "dry-run" || rec["apply_gate"] != "blocked-missing-ack" ||
		rec["dry_run"] != true || rec["closed"] != float64(0) ||
		rec["would_close"] != float64(1) || rec["candidates"] != float64(1) ||
		rec["rc"] != float64(0) || rec["ts"] == "" || rec["ts"] == nil {
		t.Fatalf("audit run record wrong: %+v", rec)
	}
	if _, ok := rec["skipped"]; !ok {
		t.Fatalf("audit run record missing skipped total: %+v", rec)
	}
}

func TestZombieCloseApplyWithWrongAckStaysDryRun(t *testing.T) {
	home, fake := setupZombieGateFixture(t)
	code, _, _ := runZombieGate(t, "-apply", "-apply-ack", "yes-please")
	if code != 0 {
		t.Fatalf("rc = %d, want 0", code)
	}
	fake.mu.Lock()
	updates := len(fake.updates)
	fake.mu.Unlock()
	if updates != 0 {
		t.Fatalf("wrong ack still applied: updates=%d", updates)
	}
	rec := readZombieAuditRun(t, filepath.Join(home, ".local", "state", "bridge", "zombie-closeout.jsonl"))
	if rec["mode"] != "dry-run" || rec["apply_gate"] != "blocked-ack-mismatch" {
		t.Fatalf("audit run record wrong: %+v", rec)
	}
}

func TestZombieCloseApplyWithEnvAckCloses(t *testing.T) {
	home, fake := setupZombieGateFixture(t)
	t.Setenv("BRIDGE_ZOMBIE_CLOSE_APPLY_ACK", zombieGateAck)
	code, out, _ := runZombieGate(t, "-apply")
	if code != 0 {
		t.Fatalf("rc = %d, want 0\nout=%s", code, out)
	}
	fake.mu.Lock()
	updates := len(fake.updates)
	status := fake.convs[0]["status"]
	fake.mu.Unlock()
	if updates != 1 || status != "cancelled" {
		t.Fatalf("env ack apply did not close: updates=%d status=%v", updates, status)
	}
	rec := readZombieAuditRun(t, filepath.Join(home, ".local", "state", "bridge", "zombie-closeout.jsonl"))
	if rec["mode"] != "apply" || rec["apply_gate"] != "passed" ||
		rec["closed"] != float64(1) || rec["rc"] != float64(0) {
		t.Fatalf("audit run record wrong: %+v", rec)
	}
}

func TestZombieCloseAckAloneNeverApplies(t *testing.T) {
	_, fake := setupZombieGateFixture(t)
	// ack 在场但没 -apply：仍是 dry-run（两段开关缺一不可）。
	code, _, _ := runZombieGate(t, "-apply-ack", zombieGateAck)
	if code != 0 {
		t.Fatalf("rc = %d, want 0", code)
	}
	fake.mu.Lock()
	updates := len(fake.updates)
	fake.mu.Unlock()
	if updates != 0 {
		t.Fatalf("ack alone applied: updates=%d", updates)
	}
}

func TestZombieCloseClientFailureStillWritesAuditRun(t *testing.T) {
	home, _ := setupZombieGateFixture(t)
	// 非法端口让 NewCodegAPI 在任何网络调用前失败；运行仍须留审计行。
	t.Setenv("CODEG_PORT", "not-a-port")
	code, _, _ := runZombieGate(t)
	if code != 1 {
		t.Fatalf("rc = %d, want 1", code)
	}
	rec := readZombieAuditRun(t, filepath.Join(home, ".local", "state", "bridge", "zombie-closeout.jsonl"))
	if rec["mode"] != "dry-run" || rec["rc"] != float64(1) {
		t.Fatalf("failure audit run record wrong: %+v", rec)
	}
	if w, _ := rec["warnings"].([]any); len(w) == 0 {
		t.Fatalf("failure audit run record missing warnings: %+v", rec)
	}
}
