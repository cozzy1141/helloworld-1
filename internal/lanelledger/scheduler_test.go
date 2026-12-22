package lanelledger

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/dispatch"
)

func seedMirror(t *testing.T, l *Ledger, id, workdir string) bridgedb.LaneTicket {
	t.Helper()
	tk, err := l.store.UpsertLaneTicket(context.Background(), bridgedb.LaneTicket{
		TicketID: "mirror-" + id, DispatchID: "dispatch-" + id, LaneID: "lane-" + id,
		AgentType: "pi", WorkingDir: workdir, PromptRef: "task-" + id,
		State: "queued", Priority: 1, MaxAttempts: 3,
		Authority: bridgedb.LaneAuthorityLegacyMirror,
	})
	if err != nil {
		t.Fatalf("seed mirror %s: %v", id, err)
	}
	return tk
}

func appendDispatchEvent(t *testing.T, path string, ev dispatch.Event) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatalf("open dispatch ledger: %v", err)
	}
	defer f.Close()
	if err := json.NewEncoder(f).Encode(ev); err != nil {
		t.Fatalf("append dispatch ledger: %v", err)
	}
}

func readShadowEntries(t *testing.T, path string) []shadowEntry {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("open shadow ledger: %v", err)
	}
	defer f.Close()
	var out []shadowEntry
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		var e shadowEntry
		if err := json.Unmarshal(sc.Bytes(), &e); err != nil {
			t.Fatalf("shadow line %q: %v", sc.Text(), err)
		}
		out = append(out, e)
	}
	if err := sc.Err(); err != nil {
		t.Fatalf("scan shadow ledger: %v", err)
	}
	return out
}

func TestScheduleShadowRecordsWouldClaimWithoutWrites(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	for i := 1; i <= 6; i++ {
		seedMirror(t, l, string(rune('a'+i-1)), "/work/bridge")
	}
	shadowPath := filepath.Join(dir, "shadow.jsonl")
	res, err := l.RunScheduler(ctx, ScheduleOptions{
		Mode: "shadow", Project: "bridge", ReadyMin: 6,
		ShadowLedger: shadowPath, OwnerID: "test-owner", AdoptMirrors: true,
	}, filepath.Join(dir, "missing-dispatch.jsonl"))
	if err != nil {
		t.Fatalf("RunScheduler shadow: %v", err)
	}
	if res.Ready != 6 || !res.CutoverReady || res.WouldAdopt != 6 || res.WouldClaim != 6 {
		t.Fatalf("shadow result = %+v, want ready/cutover and 6 would-adopt/claim", res)
	}
	if res.Adopted != 0 || res.Claimed != 0 || res.Dispatched != 0 || res.Completed != 0 {
		t.Fatalf("shadow made real progress: %+v", res)
	}
	entries := readShadowEntries(t, shadowPath)
	actions := map[string]int{}
	for _, e := range entries {
		actions[e.Action]++
		if e.CutoverReady != true {
			t.Fatalf("shadow entry missing cutover flag: %+v", e)
		}
	}
	if actions["would_adopt"] != 6 || actions["would_claim"] != 6 {
		t.Fatalf("shadow actions = %v, want 6 would_adopt + 6 would_claim", actions)
	}
	var rows, native, claimed, leased int
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT COUNT(*),
		SUM(CASE WHEN authority='native' THEN 1 ELSE 0 END),
		SUM(CASE WHEN claim_token_hash<>'' THEN 1 ELSE 0 END),
		SUM(CASE WHEN lease_expires_at>0 THEN 1 ELSE 0 END) FROM lane_queue`).Scan(&rows, &native, &claimed, &leased); err != nil {
		t.Fatalf("inspect lane_queue: %v", err)
	}
	if rows != 6 || native != 0 || claimed != 0 || leased != 0 {
		t.Fatalf("shadow wrote lane_queue: rows=%d native=%d claimed=%d leased=%d", rows, native, claimed, leased)
	}
}

func TestScheduleReadyGateBlocksBelowSix(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	for i := 1; i <= 5; i++ {
		seedMirror(t, l, string(rune('a'+i-1)), "/work/bridge")
	}
	res, err := l.RunScheduler(ctx, ScheduleOptions{
		Mode: "full", ReadyMin: 6, OwnerID: "test-owner", AdoptMirrors: true,
	}, filepath.Join(dir, "missing-dispatch.jsonl"))
	if err != nil {
		t.Fatalf("RunScheduler full: %v", err)
	}
	if res.Ready != 5 || res.CutoverReady || res.Adopted != 0 || res.Claimed != 0 {
		t.Fatalf("gate result = %+v, want ready=5 cutover=false and no writes", res)
	}
	var native int
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_queue WHERE authority='native'`).Scan(&native); err != nil {
		t.Fatalf("count native: %v", err)
	}
	if native != 0 {
		t.Fatalf("gate adopted %d native rows below threshold", native)
	}
}

func TestScheduleFullChainAdoptClaimDispatchComplete(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	ledgerPath := filepath.Join(dir, "dispatch.jsonl")
	for i := 1; i <= 6; i++ {
		seedMirror(t, l, string(rune('a'+i-1)), "/work/bridge")
	}
	opts := ScheduleOptions{Mode: "full", ReadyMin: 6, OwnerID: "test-owner", AdoptMirrors: true, LeaseTTL: time.Minute}
	res, err := l.RunScheduler(ctx, opts, ledgerPath)
	if err != nil {
		t.Fatalf("RunScheduler claim: %v", err)
	}
	if res.Adopted != 6 || res.Claimed != 6 || res.Dispatched != 0 {
		t.Fatalf("claim result = %+v, want 6 adopted+claimed and no dispatch without ledger", res)
	}
	var granted int
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_queue WHERE authority='native' AND state='granted' AND attempts=1 AND claim_token_hash<>'' AND lease_expires_at>0 AND owner_instance_id='test-owner'`).Scan(&granted); err != nil {
		t.Fatalf("inspect granted: %v", err)
	}
	if granted != 6 {
		t.Fatalf("granted rows = %d, want 6", granted)
	}

	now := time.Now().UnixMilli()
	for i := 1; i <= 6; i++ {
		id := string(rune('a' + i - 1))
		appendDispatchEvent(t, ledgerPath, dispatch.Event{
			DispatchID: "dispatch-" + id, Seq: 1, TsMS: now, Kind: dispatch.KindStarted,
			LaneID: "lane-" + id, Backend: "local", ExternalID: "ext-" + id,
			WorkingDir: "/work/bridge",
		})
	}
	res, err = l.RunScheduler(ctx, opts, ledgerPath)
	if err != nil {
		t.Fatalf("RunScheduler dispatch: %v", err)
	}
	if res.Dispatched != 6 || res.Completed != 0 {
		t.Fatalf("dispatch result = %+v, want 6 dispatched", res)
	}
	var dispatched int
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_queue WHERE state='dispatched' AND backend='local' AND dispatched_at>0`).Scan(&dispatched); err != nil {
		t.Fatalf("inspect dispatched: %v", err)
	}
	if dispatched != 6 {
		t.Fatalf("dispatched rows = %d, want 6", dispatched)
	}

	now++
	for i := 1; i <= 6; i++ {
		id := string(rune('a' + i - 1))
		appendDispatchEvent(t, ledgerPath, dispatch.Event{
			DispatchID: "dispatch-" + id, Seq: 2, TsMS: now, Kind: dispatch.KindReceipt,
			LaneID: "lane-" + id, Backend: "local", ExternalID: "ext-" + id,
			WorkingDir: "/work/bridge",
		})
	}
	res, err = l.RunScheduler(ctx, opts, ledgerPath)
	if err != nil {
		t.Fatalf("RunScheduler complete: %v", err)
	}
	if res.Completed != 6 || res.Failed != 0 {
		t.Fatalf("complete result = %+v, want 6 completed", res)
	}
	var completed int
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_queue WHERE state='completed' AND finished_at>0`).Scan(&completed); err != nil {
		t.Fatalf("inspect completed: %v", err)
	}
	if completed != 6 {
		t.Fatalf("completed rows = %d, want 6", completed)
	}
}

func TestScheduleSingleProjectClaimsOnlyThatProject(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	for _, in := range []bridgedb.LaneEnqueueInput{
		{DispatchID: "bridge-1", LaneID: "lane-bridge", AgentType: "pi", WorkingDir: "/work/bridge"},
		{DispatchID: "okx-1", LaneID: "lane-okx", AgentType: "pi", WorkingDir: "/work/okx"},
	} {
		if _, _, err := l.store.EnqueueLane(ctx, in); err != nil {
			t.Fatalf("EnqueueLane(%s): %v", in.DispatchID, err)
		}
	}
	res, err := l.RunScheduler(ctx, ScheduleOptions{
		Mode: "single", Project: "bridge", ReadyMin: 1, OwnerID: "test-owner",
	}, filepath.Join(dir, "missing-dispatch.jsonl"))
	if err != nil {
		t.Fatalf("RunScheduler single: %v", err)
	}
	if res.Claimed != 1 {
		t.Fatalf("single claimed = %d, want 1", res.Claimed)
	}
	var bridgeState, okxState string
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT state FROM lane_queue WHERE dispatch_id='bridge-1'`).Scan(&bridgeState); err != nil {
		t.Fatalf("read bridge ticket: %v", err)
	}
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT state FROM lane_queue WHERE dispatch_id='okx-1'`).Scan(&okxState); err != nil {
		t.Fatalf("read okx ticket: %v", err)
	}
	if bridgeState != "granted" || okxState != "queued" {
		t.Fatalf("states bridge=%s okx=%s, want granted/queued", bridgeState, okxState)
	}
}

func TestScheduleKillSwitchForcesOff(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	for i := 1; i <= 6; i++ {
		seedMirror(t, l, string(rune('a'+i-1)), "/work/bridge")
	}
	res, err := l.RunScheduler(ctx, ScheduleOptions{
		Mode: "full", ReadyMin: 6, OwnerID: "test-owner", AdoptMirrors: true, KillSwitch: true,
	}, filepath.Join(dir, "missing-dispatch.jsonl"))
	if err != nil {
		t.Fatalf("RunScheduler kill: %v", err)
	}
	if res.Mode != "off" || res.GateReason != "kill switch" || res.Adopted != 0 || res.Claimed != 0 {
		t.Fatalf("kill result = %+v, want off with no writes", res)
	}
	var native int
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_queue WHERE authority='native'`).Scan(&native); err != nil {
		t.Fatalf("count native: %v", err)
	}
	if native != 0 {
		t.Fatalf("kill switch adopted %d rows", native)
	}
}

func TestScheduleLeaseExpiryRequeuesWithBackoff(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	if _, _, err := l.store.EnqueueLane(ctx, bridgedb.LaneEnqueueInput{
		DispatchID: "backoff-1", LaneID: "lane-backoff", AgentType: "pi", WorkingDir: "/work/bridge",
	}); err != nil {
		t.Fatalf("EnqueueLane: %v", err)
	}
	opts := ScheduleOptions{
		Mode: "full", ReadyMin: 1, OwnerID: "test-owner",
		LeaseTTL: time.Millisecond, BackoffBase: 50 * time.Millisecond,
	}
	ledgerPath := filepath.Join(dir, "missing-dispatch.jsonl")
	res, err := l.RunScheduler(ctx, opts, ledgerPath)
	if err != nil || res.Claimed != 1 {
		t.Fatalf("first claim = %+v err %v", res, err)
	}
	time.Sleep(5 * time.Millisecond)
	res, err = l.RunScheduler(ctx, opts, ledgerPath)
	if err != nil {
		t.Fatalf("reclaim run: %v", err)
	}
	if res.Reclaimed != 1 || res.Claimed != 0 {
		t.Fatalf("reclaim run = %+v, want 1 reclaimed and no immediate claim", res)
	}
	var state string
	var attempts int
	var notBefore int64
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT state,attempts,not_before_at FROM lane_queue WHERE dispatch_id='backoff-1'`).Scan(&state, &attempts, &notBefore); err != nil {
		t.Fatalf("read backoff row: %v", err)
	}
	if state != "queued" || attempts != 1 || notBefore == 0 {
		t.Fatalf("backoff row state=%s attempts=%d not_before=%d", state, attempts, notBefore)
	}
	if _, err := l.store.SQL().ExecContext(ctx, `UPDATE lane_queue SET not_before_at=0 WHERE dispatch_id='backoff-1'`); err != nil {
		t.Fatalf("clear backoff: %v", err)
	}
	res, err = l.RunScheduler(ctx, opts, ledgerPath)
	if err != nil || res.Claimed != 1 {
		t.Fatalf("second claim = %+v err %v", res, err)
	}
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT attempts FROM lane_queue WHERE dispatch_id='backoff-1'`).Scan(&attempts); err != nil {
		t.Fatalf("read attempts: %v", err)
	}
	if attempts != 2 {
		t.Fatalf("attempts = %d, want 2", attempts)
	}
}
