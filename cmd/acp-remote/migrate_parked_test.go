package main

// SPAWN-PARKED (2026-12-25): suspend 窗到期且池仍塌时, acp-remote 写扩展
// inbox blocked (PARKED 记录, 状态仍 blocked, classification+evidence 区分),
// 请求 owner 侧入队 successor。验收冻结:
//  ①到期 -> 恰 1 条 PARKED, 字段齐, successor_dispatch_id 确定性预计算;
//    且 acp 写出的真实 inbox 文件喂 lanelledger IngestInbox 后恰 1 票
//    (拼链 TestParkedAcpInboxFileIngestedByLedgerEnqueuesSuccessorOnce,
//    本包 package main 可 import lanelledger, 故真 E2E 非等价拼法)
//  ③未到期恢复 -> 零 PARKED 零票: resume 两条既有测试恢复后直接断言
//    lane-inbox 无 blocked 文件 + 无 successor 请求 (assertNoParkedInbox)
//  ⑤operator cancel (ctx 取消) -> 零 PARKED, 不请求 successor
//  无 park 的耗尽 (挂起关闭) -> 原 blocked, 无 successor 字段

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/lanelledger"
	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/sched"
)

func parkedTestEnv(t *testing.T, lane string) string {
	t.Helper()
	t.Setenv("BRIDGE_SESSION_MIGRATE", "1")
	t.Setenv("BRIDGE_SESSION_MIGRATE_BUDGET", "")
	t.Setenv("BRIDGE_SESSION_SUSPEND_TTL", "")
	t.Setenv("BRIDGE_DISPATCH_WAIT", "")
	t.Setenv("BRIDGE_SESSION_NOALT_HEARTBEAT", "")
	t.Setenv("BRIDGE_SESSION_NOALT_SUSPEND", "1")
	t.Setenv("BRIDGE_SESSION_MIGRATE_RECHECK", "15s")
	t.Setenv("BRIDGE_LANE_ID", lane)
	state := t.TempDir()
	t.Setenv("BRIDGE_STATE_DIR", state)
	t.Setenv("HOME", t.TempDir())
	return state
}

func readBlockedEvents(t *testing.T, state, lane string) []map[string]any {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(state, "lane-inbox", lane, "*-blocked-*.json"))
	if err != nil {
		t.Fatal(err)
	}
	var out []map[string]any
	for _, m := range matches {
		raw, err := os.ReadFile(m)
		if err != nil {
			t.Fatal(err)
		}
		var ev map[string]any
		if err := json.Unmarshal(raw, &ev); err != nil {
			t.Fatalf("blocked event 不是 JSON: %v %s", err, raw)
		}
		out = append(out, ev)
	}
	return out
}

func parkedRunner(t *testing.T, sid string) (*acpRunner, *vclock) {
	t.Helper()
	r, _ := testRunner(t, nil)
	r.cfg.localCwd = t.TempDir()
	r.cfg.remoteCwd = "/work/bridge"
	r.ctx = context.Background()
	r.dispatchExternalID = sid
	r.notePromptRequest([]byte(`{"jsonrpc":"2.0","id":"p-parked","method":"session/prompt","params":{"sessionId":"` + sid + `"}}`))
	var out bytes.Buffer
	r.rawOutWriter = &out
	vc := newVClock()
	r.nowFn = vc.now
	r.sleepFn = vc.sleep
	dead := migrateTargetFixture("colab-e", sched.ColabLease{Status: "lost"}, "")
	r.admitFn = func(preflight.Options) []preflight.Target { return []preflight.Target{dead} }
	return r, vc
}

// ① suspend cap 到期: 恰 1 条 PARKED 扩展 blocked, 字段齐。
func TestNoAltParkExpiredWritesParkedInboxSuccessorRequest(t *testing.T) {
	state := parkedTestEnv(t, "lane-parked-expired")
	r, vc := parkedRunner(t, "sid-parked")
	r.dispatchID = "disp-orig-1"
	dead := migrateTargetFixture("colab-e", sched.ColabLease{Status: "lost"}, "")

	_, _, _, fatal := r.migrateSession(nil, migrateResult(), []preflight.Target{dead}, 0)
	if fatal == nil || fatal.action != stepFatal {
		t.Fatalf("挂起上限耗尽应 fatal: %+v", fatal)
	}
	if got := vc.waited(); got != 2*time.Hour {
		t.Fatalf("虚拟挂起应恰好等待 2h, 实际 %s", got)
	}
	evs := readBlockedEvents(t, state, "lane-parked-expired")
	if len(evs) != 1 {
		t.Fatalf("应恰 1 条 PARKED blocked, 实得 %d: %v", len(evs), evs)
	}
	ev := evs[0]
	want := map[string]any{
		"kind":                  "blocked",
		"state":                 "PARKED",
		"classification":        "pool-collapse-parked",
		"requeue":               true,
		"successor_requested":   true,
		"successor_dispatch_id": "parked-requeue:disp-orig-1",
		"dispatch_id":           "disp-orig-1",
		"lane_id":               "lane-parked-expired",
		"external_id":           "sid-parked",
		"marker":                "no_alternative_lease_blocked",
		"error_code":            "no_alternative_lease",
		"prompt_ref":            "",
		"prompt_ref_status":     "unavailable_in_acp_remote",
		"remote_cwd":            "/work/bridge",
		"local_cwd":             r.cfg.localCwd,
	}
	for k, v := range want {
		got, ok := ev[k]
		if !ok {
			t.Fatalf("PARKED 缺字段 %s: %v", k, ev)
		}
		if got != v {
			t.Fatalf("PARKED 字段 %s=%v want %v (ev=%v)", k, got, v, ev)
		}
	}
	parkedSince, _ := ev["parked_since_ms"].(float64)
	deadlineMS, _ := ev["suspend_deadline_ms"].(float64)
	elapsedMS, _ := ev["elapsed_ms"].(float64)
	if parkedSince <= 0 || deadlineMS <= parkedSince {
		t.Fatalf("parked_since_ms/suspend_deadline_ms 不合理: %v %v", parkedSince, deadlineMS)
	}
	if elapsedMS < float64((2 * time.Hour).Milliseconds()) {
		t.Fatalf("elapsed_ms=%v 应 >= 2h cap", elapsedMS)
	}
	// 无快照: checkpoint 指针显式 no_snapshot, commit 显式空, 不冒充已推。
	cp, ok := ev["checkpoint"].(map[string]any)
	if !ok {
		t.Fatalf("PARKED 缺 checkpoint 对象: %v", ev)
	}
	if cp["status"] != "no_snapshot" || cp["commit"] != "" {
		t.Fatalf("无快照 checkpoint 应 status=no_snapshot commit=\"\": %v", cp)
	}
	if ref, _ := cp["ref"].(string); !strings.HasPrefix(ref, "refs/heads/wip/") {
		t.Fatalf("checkpoint.ref 应为确定性 wip ref: %v", cp)
	}
	if _, ok := cp["repos"]; !ok {
		t.Fatalf("checkpoint 缺 repos 键: %v", cp)
	}
	if _, ok := cp["snapshot_path"]; !ok {
		t.Fatalf("checkpoint 缺 snapshot_path 键: %v", cp)
	}
}

// checkpoint 指针来自控制面快照: ref/commit/at/repos/snapshot_path 齐。
func TestParkedRecordCheckpointPointerFromSnapshot(t *testing.T) {
	state := parkedTestEnv(t, "lane-parked-ckpt")
	home := os.Getenv("HOME")
	snapDir := filepath.Join(home, ".local", "state", "bridge", "session-git")
	if err := os.MkdirAll(snapDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// trace=t-runner (testRunner), snapshotFileKey(trace) -> t-runner.json
	snap := map[string]any{
		"head": "head-aaa", "branch": "fix/x", "dirty": true, "at": 1766600000,
		"checkpoint_ref":    "refs/heads/wip/lane-parked-ckpt",
		"checkpoint_commit": "ckpt-commit-123", "checkpoint_at": 1766600100,
		"repos": []map[string]any{{
			"path": "/work/bridge", "head": "head-aaa", "branch": "fix/x", "dirty": true,
			"checkpoint_ref":    "refs/heads/wip/lane-parked-ckpt",
			"checkpoint_commit": "ckpt-commit-123", "checkpoint_at": 1766600100,
		}},
	}
	raw, _ := json.Marshal(snap)
	snapPath := filepath.Join(snapDir, "t-runner.json")
	if err := os.WriteFile(snapPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	r, _ := parkedRunner(t, "sid-ckpt")
	// 无原 dispatch_id: successor id 走 lane:external 确定性回退。
	dead := migrateTargetFixture("colab-e", sched.ColabLease{Status: "lost"}, "")
	_, _, _, fatal := r.migrateSession(nil, migrateResult(), []preflight.Target{dead}, 0)
	if fatal == nil {
		t.Fatal("挂起上限耗尽应 fatal")
	}
	evs := readBlockedEvents(t, state, "lane-parked-ckpt")
	if len(evs) != 1 {
		t.Fatalf("应恰 1 条 PARKED, 实得 %d", len(evs))
	}
	ev := evs[0]
	if ev["successor_dispatch_id"] != "parked-requeue:lane-parked-ckpt:sid-ckpt" {
		t.Fatalf("successor_dispatch_id 回退形态不对: %v", ev["successor_dispatch_id"])
	}
	cp, ok := ev["checkpoint"].(map[string]any)
	if !ok {
		t.Fatalf("缺 checkpoint: %v", ev)
	}
	if cp["ref"] != "refs/heads/wip/lane-parked-ckpt" || cp["commit"] != "ckpt-commit-123" {
		t.Fatalf("checkpoint ref/commit 应来自快照: %v", cp)
	}
	if cp["status"] == "no_snapshot" || cp["status"] == "" {
		t.Fatalf("有快照+checkpoint commit 时 status 不得为 no_snapshot/空: %v", cp)
	}
	if at, _ := cp["at"].(float64); at != 1766600100 {
		t.Fatalf("checkpoint.at=%v want 1766600100", cp["at"])
	}
	if cp["snapshot_path"] != snapPath {
		t.Fatalf("checkpoint.snapshot_path=%v want %s", cp["snapshot_path"], snapPath)
	}
	repos, ok := cp["repos"].([]any)
	if !ok || len(repos) != 1 {
		t.Fatalf("checkpoint.repos 应含 1 个仓库: %v", cp["repos"])
	}
	repo0, _ := repos[0].(map[string]any)
	if repo0["path"] != "/work/bridge" || repo0["checkpoint_commit"] != "ckpt-commit-123" {
		t.Fatalf("checkpoint.repos[0] 字段不对: %v", repo0)
	}
}

// 挂起关闭的耗尽 (未 park): 原 blocked, 无 successor 请求字段。
func TestMigrationExhaustedWithoutParkNoSuccessor(t *testing.T) {
	state := parkedTestEnv(t, "lane-no-park")
	t.Setenv("BRIDGE_SESSION_NOALT_SUSPEND", "off")
	t.Setenv("BRIDGE_SESSION_MIGRATE_BUDGET", "10m")
	r, vc := parkedRunner(t, "sid-nopark")
	r.dispatchID = "disp-nopark"
	// 睡过头越过 attempt deadline, 终局必写原 blocked (非 recoverable)。
	r.sleepFn = func(d time.Duration) bool { return vc.sleep(d + time.Second) }
	dead := migrateTargetFixture("colab-e", sched.ColabLease{Status: "lost"}, "")
	_, _, _, fatal := r.migrateSession(nil, migrateResult(), []preflight.Target{dead}, 0)
	if fatal == nil {
		t.Fatal("预算耗尽应 fatal")
	}
	evs := readBlockedEvents(t, state, "lane-no-park")
	if len(evs) != 1 {
		t.Fatalf("应恰 1 条原 blocked, 实得 %d: %v", len(evs), evs)
	}
	ev := evs[0]
	for _, k := range []string{"state", "successor_requested", "successor_dispatch_id", "checkpoint"} {
		if _, ok := ev[k]; ok {
			t.Fatalf("未 park 的 blocked 不得带 %s: %v", k, ev)
		}
	}
	if ev["classification"] == "pool-collapse-parked" {
		t.Fatalf("未 park 不得标 pool-collapse-parked: %v", ev)
	}
}

// ⑤ operator cancel: 挂起中 ctx 取消 (且时钟已越过 deadline) -> 零 PARKED,
// 不请求 successor (原 blocked 形态)。
func TestParkedOperatorCancelNoSuccessorRequest(t *testing.T) {
	state := parkedTestEnv(t, "lane-parked-cancel")
	r, vc := parkedRunner(t, "sid-cancel")
	r.dispatchID = "disp-cancel"
	ctx, cancel := context.WithCancel(context.Background())
	r.ctx = ctx
	r.sleepFn = func(d time.Duration) bool {
		vc.sleep(3 * time.Hour) // 越过 suspend deadline
		cancel()                // operator cancel
		return false
	}
	dead := migrateTargetFixture("colab-e", sched.ColabLease{Status: "lost"}, "")
	_, _, _, fatal := r.migrateSession(nil, migrateResult(), []preflight.Target{dead}, 0)
	if fatal == nil {
		t.Fatal("取消后应 fatal 收场")
	}
	evs := readBlockedEvents(t, state, "lane-parked-cancel")
	for _, ev := range evs {
		if ev["state"] == "PARKED" || ev["successor_requested"] == true ||
			ev["classification"] == "pool-collapse-parked" {
			t.Fatalf("operator cancel 不得写 PARKED/successor 请求: %v", ev)
		}
	}
}

// assertNoParkedInbox ③直接断言: resume 恢复后 lane-inbox 无 blocked
// 文件 (目录不存在=空), 且任何文件都不带 successor 请求
// (successor_requested / successor_dispatch_id / PARKED 标记)。
// .lock 等非事件文件不算 blocked, 但内容仍扫 successor 标记。
func assertNoParkedInbox(t *testing.T, state string) {
	t.Helper()
	root := filepath.Join(state, "lane-inbox")
	if _, err := os.Stat(root); os.IsNotExist(err) {
		return
	}
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		if strings.Contains(d.Name(), "-blocked-") {
			t.Fatalf("③未到期恢复不得写 blocked 文件: %s", path)
		}
		raw, rerr := os.ReadFile(path)
		if rerr != nil {
			return rerr
		}
		for _, mark := range []string{
			`"successor_requested":true`, `"successor_dispatch_id"`,
			`"state":"PARKED"`, "pool-collapse-parked",
		} {
			if strings.Contains(string(raw), mark) {
				t.Fatalf("③未到期恢复不得有 successor 请求/PARKED (%s): %s: %s", mark, path, raw)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// ①拼链 E2E: acp 虚拟时钟到期写出的真实 inbox 文件 (未经手工组装)
// -> lanelledger IngestInbox 消费 (seed prompt_ref) -> lane_queue 恰 1 票
// + evidence/payload 与 inbox 文件双向对账。重复 ingest 仍恰 1。
func TestParkedAcpInboxFileIngestedByLedgerEnqueuesSuccessorOnce(t *testing.T) {
	state := parkedTestEnv(t, "lane-parked-e2e")
	r, vc := parkedRunner(t, "sid-parked-e2e")
	r.dispatchID = "disp-e2e-1"
	dead := migrateTargetFixture("colab-e", sched.ColabLease{Status: "lost"}, "")

	_, _, _, fatal := r.migrateSession(nil, migrateResult(), []preflight.Target{dead}, 0)
	if fatal == nil || fatal.action != stepFatal {
		t.Fatalf("挂起上限耗尽应 fatal: %+v", fatal)
	}
	if got := vc.waited(); got != 2*time.Hour {
		t.Fatalf("虚拟挂起应恰好等待 2h, 实际 %s", got)
	}
	evs := readBlockedEvents(t, state, "lane-parked-e2e")
	if len(evs) != 1 {
		t.Fatalf("acp 应写恰 1 条 PARKED inbox 文件, 实得 %d: %v", len(evs), evs)
	}
	ev := evs[0]
	if ev["state"] != "PARKED" || ev["successor_dispatch_id"] != "parked-requeue:disp-e2e-1" {
		t.Fatalf("acp inbox 文件 PARKED 形态不对: %v", ev)
	}
	cp, _ := ev["checkpoint"].(map[string]any)

	// owner 侧 seed: 原 session running + prompt_ref (三源之一 metadata)。
	ctx := context.Background()
	now := time.Now()
	dbPath := filepath.Join(t.TempDir(), "bridge.db")
	ledger, err := lanelledger.Open(ctx, lanelledger.Options{Path: dbPath})
	if err != nil {
		t.Fatal(err)
	}
	defer ledger.Close()
	if _, err := ledger.Register(ctx, lanelledger.RegisterInput{
		LaneID: "lane-parked-e2e", State: lanelledger.StateRunning,
		ExternalID: "sid-parked-e2e", DispatchID: "disp-e2e-1",
		Folder:    "/work/bridge",
		Metadata:  map[string]any{"prompt_ref": "tasks/parked-e2e.md"},
		CreatedAt: now.Add(-3 * time.Hour).UnixMilli(),
		UpdatedAt: now.Add(-time.Minute).UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}

	// 真实文件直喂: root 即 acp 写入的 <state>/lane-inbox, 不复制不改写。
	inboxRoot := filepath.Join(state, "lane-inbox")
	for i := 0; i < 3; i++ {
		res, err := ledger.IngestInbox(ctx, inboxRoot, time.Time{})
		if err != nil {
			t.Fatalf("ingest #%d: %v", i, err)
		}
		if res.Errors != 0 || res.Scanned != 1 {
			t.Fatalf("ingest #%d 应 scanned=1 errors=0, 实得 %+v", i, res)
		}
		if i == 0 && res.New != 1 {
			t.Fatalf("首次 ingest 应 new=1, 实得 %+v", res)
		}
	}

	// lane_queue 恰 1 票 (导出视图 + 直查表双口径)。
	entries, err := ledger.QueueEntriesFromUnified(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var tickets []lanelledger.QueueEntry
	for _, e := range entries {
		if e.DispatchID == "parked-requeue:disp-e2e-1" {
			tickets = append(tickets, e)
		}
	}
	if len(tickets) != 1 {
		t.Fatalf("successor 票应恰 1, 实得 %d (entries=%+v)", len(tickets), entries)
	}
	tk := tickets[0]
	if tk.LaneID != "lane-parked-e2e" || tk.AgentType != "lane" ||
		tk.WorkingDir != "/work/bridge" || tk.PromptRef != "tasks/parked-e2e.md" ||
		tk.State != "queued" || tk.ExternalID != "sid-parked-e2e" {
		t.Fatalf("successor 票字段不对: %+v", tk)
	}
	rawDB, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath)+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer rawDB.Close()
	var queueN, inboxN, maxAttempts int
	var payloadJSON string
	if err := rawDB.QueryRowContext(ctx,
		`SELECT count(*) FROM lane_queue WHERE dispatch_id='parked-requeue:disp-e2e-1'`).Scan(&queueN); err != nil {
		t.Fatal(err)
	}
	if err := rawDB.QueryRowContext(ctx,
		`SELECT count(*) FROM lane_inbox WHERE lane_id='lane-parked-e2e'`).Scan(&inboxN); err != nil {
		t.Fatal(err)
	}
	if queueN != 1 || inboxN != 1 {
		t.Fatalf("lane_queue/lane_inbox 应恰 1/1, 实得 %d/%d", queueN, inboxN)
	}
	if err := rawDB.QueryRowContext(ctx,
		`SELECT payload_json,max_attempts FROM lane_queue WHERE dispatch_id='parked-requeue:disp-e2e-1'`).
		Scan(&payloadJSON, &maxAttempts); err != nil {
		t.Fatal(err)
	}
	if maxAttempts != 5 {
		t.Fatalf("successor max_attempts=%d want 5", maxAttempts)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(payloadJSON), &payload); err != nil {
		t.Fatal(err)
	}
	// payload 与 acp inbox 文件逐项对账 (checkpoint 指针/时刻/id 全来自文件)。
	wantPayload := map[string]any{
		"reason": "pool_collapse_parked", "class": "parked",
		"lane_id": "lane-parked-e2e", "external_id": "sid-parked-e2e",
		"error_code":            ev["error_code"],
		"checkpoint_ref":        cp["ref"],
		"checkpoint_commit":     cp["commit"],
		"checkpoint_status":     cp["status"],
		"snapshot_path":         cp["snapshot_path"],
		"prompt_ref":            "tasks/parked-e2e.md",
		"prompt_ref_status":     ev["prompt_ref_status"],
		"parked_since_ms":       ev["parked_since_ms"],
		"suspend_deadline_ms":   ev["suspend_deadline_ms"],
		"dispatch_id":           "disp-e2e-1",
		"successor_dispatch_id": "parked-requeue:disp-e2e-1",
	}
	for k, v := range wantPayload {
		if payload[k] != v {
			t.Fatalf("successor payload %s=%v want %v (payload=%v ev=%v)", k, payload[k], v, payload, ev)
		}
	}

	// 原 session 非终局 blocked + evidence 双向对账。
	lane, err := ledger.Get(ctx, "lane-parked-e2e")
	if err != nil {
		t.Fatal(err)
	}
	if lanelledger.CanonicalState(lane.State) != lanelledger.StateBlocked || lane.FinishedAt != 0 {
		t.Fatalf("原 session 应非终局 blocked 且 FinishedAt=0, 实得 state=%s finished=%d", lane.State, lane.FinishedAt)
	}
	evStr := func(k string) string { s, _ := lane.Evidence[k].(string); return s }
	if evStr("parked_successor_status") != "enqueued" ||
		evStr("parked_successor_ticket_id") != tk.TicketID ||
		evStr("parked_successor_dispatch_id") != "parked-requeue:disp-e2e-1" ||
		evStr("parked_dispatch_id") != "disp-e2e-1" ||
		evStr("parked_classification") != "pool-collapse-parked" ||
		evStr("parked_checkpoint_ref") != cp["ref"] ||
		evStr("parked_checkpoint_status") != cp["status"] {
		t.Fatalf("evidence 对账不对: %v (ticket=%s)", lane.Evidence, tk.TicketID)
	}
	if lane.Evidence["parked_since_ms"] != ev["parked_since_ms"] ||
		lane.Evidence["parked_suspend_deadline_ms"] != ev["suspend_deadline_ms"] {
		t.Fatalf("evidence 时刻应与 inbox 文件一致: ev=%v evidence=%v", ev, lane.Evidence)
	}
}
