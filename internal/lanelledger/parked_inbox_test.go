package lanelledger

// SPAWN-PARKED (2026-12-25) owner 侧验收冻结:
//  ①PARKED inbox + prompt_ref -> 恰 1 successor 票 (字段齐) + 双向
//    dispatch_id 对账 + 原 session 非终局 (blocked)
//  ②prompt_ref 空 -> PARKED 在, 零票, successor_status=skipped_no_prompt_ref
//    + skip_reason + 带 dispatch_id 结构化日志/事件
//  ④重复 tick N>=3 含重启重放 -> 仍恰 1+1 (确定性 id + 唯一约束)
//  ④b PARKED 已写 successor 未入中间态 -> tick 补入恰 1
//  ⑤operator cancel (lane 已终局 abandoned) -> 零票不复活

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func parkedInboxPayload(laneID, extID, origDispatch string) map[string]any {
	return map[string]any{
		"v": 1, "lane_id": laneID, "external_id": extID, "kind": "blocked",
		"marker":     "no_alternative_lease_blocked",
		"summary":    "no_alternative_lease: pool collapsed",
		"error_code": "no_alternative_lease", "trace": "no_alternative_lease",
		"state": "PARKED", "classification": "pool-collapse-parked",
		"requeue": true, "successor_requested": true,
		"successor_dispatch_id": "parked-requeue:" + origDispatch,
		"dispatch_id":           origDispatch,
		"parked_since_ms":       int64(1766600000000),
		"suspend_deadline_ms":   int64(1766607200000),
		"elapsed_ms":            int64(7200000),
		"checkpoint": map[string]any{
			"ref": "refs/heads/wip/" + laneID, "commit": "ckpt-commit-123",
			"at": int64(1766600100), "status": "pushed",
			"snapshot_path": "/state/session-git/t.json",
			"repos": []map[string]any{{"path": "/work/bridge", "head": "head-aaa",
				"checkpoint_ref":    "refs/heads/wip/" + laneID,
				"checkpoint_commit": "ckpt-commit-123", "checkpoint_at": int64(1766600100)}},
		},
		"prompt_ref": "", "prompt_ref_status": "unavailable_in_acp_remote",
		"remote_cwd": "/work/bridge", "local_cwd": "/tmp/lane-local",
		"seq": 1, "ts": "2026-12-25T00:00:00Z", "ts_compact": "20261225T000000Z",
	}
}

func writeParkedInbox(t *testing.T, root, laneID string, payload map[string]any) {
	t.Helper()
	dir := filepath.Join(root, laneID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "000001-blocked-20261225T000000Z.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func countRows(t *testing.T, l *Ledger, query string, args ...any) int {
	t.Helper()
	var n int
	if err := l.store.SQL().QueryRowContext(context.Background(), query, args...).Scan(&n); err != nil {
		t.Fatalf("count %q: %v", query, err)
	}
	return n
}

// ①+④: 入队恰 1, 字段齐, 双向对账, 原 session 非终局; 重复 ingest +
// 重启重放仍恰 1+1。
func TestParkedInboxIngestEnqueuesSuccessorOnce(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	now := time.UnixMilli(1766607300000)
	l.opts.Now = func() time.Time { return now }
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-parked-1", State: StateRunning, ExternalID: "ext-parked-1",
		DispatchID: "disp-orig-1", Folder: "/work/bridge",
		Metadata:  map[string]any{"prompt_ref": "tasks/parked-1.md"},
		CreatedAt: now.Add(-3 * time.Hour).UnixMilli(),
		UpdatedAt: now.Add(-time.Minute).UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(dir, "inbox")
	writeParkedInbox(t, root, "lane-parked-1", parkedInboxPayload("lane-parked-1", "ext-parked-1", "disp-orig-1"))

	for i := 0; i < 3; i++ {
		if _, err := l.IngestInbox(ctx, root, time.Time{}); err != nil {
			t.Fatalf("ingest #%d: %v", i, err)
		}
	}
	// 重启重放: 关库重开同一 DB 再 ingest。
	dbPath := l.Path()
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	l2, err := Open(ctx, Options{Path: dbPath, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	defer l2.Close()
	l = l2
	if _, err := l.IngestInbox(ctx, root, time.Time{}); err != nil {
		t.Fatalf("ingest after restart: %v", err)
	}

	if n := countRows(t, l, `SELECT count(*) FROM lane_inbox WHERE lane_id='lane-parked-1'`); n != 1 {
		t.Fatalf("PARKED inbox 行应恰 1, 实得 %d", n)
	}
	if n := countRows(t, l, `SELECT count(*) FROM lane_queue WHERE dispatch_id='parked-requeue:disp-orig-1'`); n != 1 {
		t.Fatalf("successor 票应恰 1, 实得 %d", n)
	}
	var ticketID, laneID, agentType, workingDir, promptRef, payloadJSON, state string
	var maxAttempts int
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT ticket_id,lane_id,agent_type,working_dir,prompt_ref,payload_json,state,max_attempts
		 FROM lane_queue WHERE dispatch_id='parked-requeue:disp-orig-1'`).
		Scan(&ticketID, &laneID, &agentType, &workingDir, &promptRef, &payloadJSON, &state, &maxAttempts); err != nil {
		t.Fatal(err)
	}
	if laneID != "lane-parked-1" || agentType != "lane" || workingDir != "/work/bridge" ||
		promptRef != "tasks/parked-1.md" || state != "queued" || maxAttempts != 5 {
		t.Fatalf("successor 票字段不对: lane=%s agent=%s dir=%s prompt_ref=%s state=%s max=%d",
			laneID, agentType, workingDir, promptRef, state, maxAttempts)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(payloadJSON), &payload); err != nil {
		t.Fatal(err)
	}
	wantPayload := map[string]any{
		"reason": "pool_collapse_parked", "class": "parked",
		"lane_id": "lane-parked-1", "external_id": "ext-parked-1",
		"trace": "no_alternative_lease", "error_code": "no_alternative_lease",
		"checkpoint_ref":    "refs/heads/wip/lane-parked-1",
		"checkpoint_commit": "ckpt-commit-123", "checkpoint_status": "pushed",
		"snapshot_path":     "/state/session-git/t.json",
		"prompt_ref_status": "unavailable_in_acp_remote",
	}
	for k, v := range wantPayload {
		if payload[k] != v {
			t.Fatalf("successor payload %s=%v want %v (payload=%v)", k, payload[k], v, payload)
		}
	}
	for _, k := range []string{"parked_at_ms", "suspend_deadline_ms"} {
		if _, ok := payload[k]; !ok {
			t.Fatalf("successor payload 缺 %s: %v", k, payload)
		}
	}

	lane, err := l.Get(ctx, "lane-parked-1")
	if err != nil {
		t.Fatal(err)
	}
	if CanonicalState(lane.State) != StateBlocked || isTerminalLaneState(lane.State) {
		t.Fatalf("原 session 应非终局 blocked, 实得 %s", lane.State)
	}
	ev := lane.Evidence
	if evidenceString(ev, "parked_successor_status") != "enqueued" {
		t.Fatalf("evidence parked_successor_status=%q want enqueued (ev=%v)",
			evidenceString(ev, "parked_successor_status"), ev)
	}
	if evidenceString(ev, "parked_successor_ticket_id") != ticketID {
		t.Fatalf("evidence ticket_id=%q want %q (双向对账)",
			evidenceString(ev, "parked_successor_ticket_id"), ticketID)
	}
	if evidenceString(ev, "parked_successor_dispatch_id") != "parked-requeue:disp-orig-1" {
		t.Fatalf("evidence successor_dispatch_id=%q", evidenceString(ev, "parked_successor_dispatch_id"))
	}
	if evidenceString(ev, "parked_classification") != "pool-collapse-parked" ||
		evidenceString(ev, "parked_checkpoint_commit") != "ckpt-commit-123" {
		t.Fatalf("evidence parked_* 不齐: %v", ev)
	}
}

// ② prompt_ref 三源皆空: PARKED 在, 零票, skipped 可见 + 结构化日志带 dispatch_id。
func TestParkedInboxNoPromptRefSkippedVisible(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	now := time.UnixMilli(1766607300000)
	l.opts.Now = func() time.Time { return now }
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-parked-2", State: StateRunning, ExternalID: "ext-parked-2",
		DispatchID: "disp-orig-2", Folder: "/work/bridge",
		CreatedAt: now.Add(-3 * time.Hour).UnixMilli(),
		UpdatedAt: now.Add(-time.Minute).UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(dir, "inbox")
	writeParkedInbox(t, root, "lane-parked-2", parkedInboxPayload("lane-parked-2", "ext-parked-2", "disp-orig-2"))

	var logBuf bytes.Buffer
	oldOut := log.Writer()
	log.SetOutput(&logBuf)
	defer log.SetOutput(oldOut)

	for i := 0; i < 3; i++ {
		if _, err := l.IngestInbox(ctx, root, time.Time{}); err != nil {
			t.Fatalf("ingest #%d: %v", i, err)
		}
	}
	if n := countRows(t, l, `SELECT count(*) FROM lane_queue WHERE dispatch_id='parked-requeue:disp-orig-2'`); n != 0 {
		t.Fatalf("无 prompt_ref 应零票, 实得 %d", n)
	}
	lane, err := l.Get(ctx, "lane-parked-2")
	if err != nil {
		t.Fatal(err)
	}
	if CanonicalState(lane.State) != StateBlocked {
		t.Fatalf("PARKED lane 应 blocked, 实得 %s", lane.State)
	}
	if got := evidenceString(lane.Evidence, "parked_successor_status"); got != "skipped_no_prompt_ref" {
		t.Fatalf("parked_successor_status=%q want skipped_no_prompt_ref (ev=%v)", got, lane.Evidence)
	}
	if evidenceString(lane.Evidence, "parked_successor_skip_reason") == "" {
		t.Fatalf("缺 parked_successor_skip_reason: %v", lane.Evidence)
	}
	if !strings.Contains(logBuf.String(), "parked-requeue:disp-orig-2") ||
		!strings.Contains(logBuf.String(), "skipped_no_prompt_ref") {
		t.Fatalf("结构化日志应带 dispatch_id 与 skipped 状态, 实得: %s", logBuf.String())
	}
	// 结构化事件同样带 dispatch_id, 且不因重复 tick 刷屏 (恰 1 条 skip 事件)。
	if n := countRows(t, l,
		`SELECT count(*) FROM lane_events WHERE lane_id='lane-parked-2' AND kind='parked_successor_skipped'`); n != 1 {
		t.Fatalf("parked_successor_skipped 事件应恰 1, 实得 %d", n)
	}

	// ④b 中间态补入: prompt_ref 后到 (metadata 补齐) -> 下一 tick 补入恰 1。
	if _, err := l.Register(ctx, RegisterInput{
		LaneID:   "lane-parked-2",
		Metadata: map[string]any{"prompt_ref": "tasks/parked-2.md"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.IngestInbox(ctx, root, time.Time{}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.IngestInbox(ctx, root, time.Time{}); err != nil {
		t.Fatal(err)
	}
	if n := countRows(t, l, `SELECT count(*) FROM lane_queue WHERE dispatch_id='parked-requeue:disp-orig-2'`); n != 1 {
		t.Fatalf("prompt_ref 补齐后应补入恰 1 票, 实得 %d", n)
	}
	lane, err = l.Get(ctx, "lane-parked-2")
	if err != nil {
		t.Fatal(err)
	}
	if got := evidenceString(lane.Evidence, "parked_successor_status"); got != "enqueued" {
		t.Fatalf("补入后 status=%q want enqueued", got)
	}
}

// ④b' PARKED evidence 在但票缺失 (崩溃中间态) -> reconcile tick 补入恰 1。
func TestParkedReconcileTickBackfillsMissingSuccessor(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-parked-3", State: StateRunning, ExternalID: "ext-parked-3",
		DispatchID: "disp-orig-3", Folder: "/work/bridge",
		Metadata:  map[string]any{"prompt_ref": "tasks/parked-3.md"},
		CreatedAt: now.Add(-3 * time.Hour).UnixMilli(),
		UpdatedAt: now.Add(-time.Minute).UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(dir, "inbox")
	writeParkedInbox(t, root, "lane-parked-3", parkedInboxPayload("lane-parked-3", "ext-parked-3", "disp-orig-3"))
	if _, err := l.IngestInbox(ctx, root, time.Time{}); err != nil {
		t.Fatal(err)
	}
	// 模拟中间态: 票被删/未入, evidence 回到未入队 (崩溃点在 enqueue 前)。
	if _, err := l.store.SQL().ExecContext(ctx,
		`DELETE FROM lane_queue WHERE dispatch_id='parked-requeue:disp-orig-3'`); err != nil {
		t.Fatal(err)
	}
	if _, err := l.touchLane(ctx, "lane-parked-3", func(x *Lane) error {
		x.Evidence = mergeMap(x.Evidence, map[string]any{
			"parked_successor_status": "", "parked_successor_ticket_id": "",
		})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	opts := ReconcileOptions{
		Now: now, TranscriptRoot: filepath.Join(dir, "transcripts"), InboxRoot: root,
		SpawnAfter: 10 * time.Minute, StallAfter: 10 * time.Minute, ZombieAfter: 90 * time.Minute,
		SkipQueueSync: true, SkipDispatchSync: true, SkipTaskSync: true, SkipCodegSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
	for i := 0; i < 3; i++ {
		res, err := l.ReconcileLanes(ctx, opts)
		if err != nil {
			t.Fatalf("reconcile #%d: %v", i, err)
		}
		if len(res.Errors) != 0 {
			t.Fatalf("reconcile #%d errors: %v", i, res.Errors)
		}
	}
	if n := countRows(t, l, `SELECT count(*) FROM lane_queue WHERE dispatch_id='parked-requeue:disp-orig-3'`); n != 1 {
		t.Fatalf("tick 补入后 successor 应恰 1, 实得 %d", n)
	}
}

// ⑤ operator cancel: lane 已 abandoned (终局) 后 PARKED 到达 -> 零票不复活。
func TestParkedOperatorCancelledLaneNotResurrected(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	now := time.UnixMilli(1766607300000)
	l.opts.Now = func() time.Time { return now }
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-parked-4", State: StateAbandoned, ExternalID: "ext-parked-4",
		DispatchID: "disp-orig-4", Folder: "/work/bridge",
		LastError: "operator cancelled",
		Metadata:  map[string]any{"prompt_ref": "tasks/parked-4.md"},
		CreatedAt: now.Add(-3 * time.Hour).UnixMilli(),
		UpdatedAt: now.Add(-time.Minute).UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(dir, "inbox")
	writeParkedInbox(t, root, "lane-parked-4", parkedInboxPayload("lane-parked-4", "ext-parked-4", "disp-orig-4"))
	for i := 0; i < 3; i++ {
		if _, err := l.IngestInbox(ctx, root, time.Time{}); err != nil {
			t.Fatal(err)
		}
	}
	if n := countRows(t, l, `SELECT count(*) FROM lane_queue WHERE dispatch_id='parked-requeue:disp-orig-4'`); n != 0 {
		t.Fatalf("operator cancel 后应零票, 实得 %d", n)
	}
	lane, err := l.Get(ctx, "lane-parked-4")
	if err != nil {
		t.Fatal(err)
	}
	if CanonicalState(lane.State) != StateAbandoned {
		t.Fatalf("终局 lane 不得被 PARKED 复活, 实得 %s", lane.State)
	}
	if got := evidenceString(lane.Evidence, "parked_successor_status"); !strings.HasPrefix(got, "skipped") {
		t.Fatalf("parked_successor_status=%q want skipped_*", got)
	}
}
