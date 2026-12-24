package lanelledger

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// Shadow claim rehearsal must show, per ticket, whether it could actually
// dispatch in real mode: prompt_ref present (sink hard-requires it),
// working_dir present, attempts within max. A ticket missing prompt_ref
// must be visibly blocked, not counted as plain would_claim.
func TestScheduleShadowWouldDispatchEvidence(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	seed := func(id, promptRef string) {
		_, err := l.store.UpsertLaneTicket(ctx, bridgedb.LaneTicket{
			TicketID: "mirror-" + id, DispatchID: "dispatch-" + id, LaneID: "lane-" + id,
			AgentType: "pi", WorkingDir: "/work/bridge", PromptRef: promptRef,
			State: "queued", Priority: 1, MaxAttempts: 3,
			Authority: bridgedb.LaneAuthorityLegacyMirror,
		})
		if err != nil {
			t.Fatalf("seed %s: %v", id, err)
		}
	}
	for i := 1; i <= 5; i++ {
		seed(string(rune('a'+i-1)), "task-"+string(rune('a'+i-1)))
	}
	seed("z", "") // successor ticket without prompt_ref: sink would reject
	shadowPath := filepath.Join(dir, "shadow.jsonl")
	res, err := l.RunScheduler(ctx, ScheduleOptions{
		Mode: "shadow", Project: "bridge", ReadyMin: 6,
		ShadowLedger: shadowPath, OwnerID: "test-owner", AdoptMirrors: true,
	}, filepath.Join(dir, "missing-dispatch.jsonl"))
	if err != nil {
		t.Fatalf("RunScheduler shadow: %v", err)
	}
	if res.WouldDispatchable != 5 || res.WouldBlocked != 1 {
		t.Fatalf("dispatchable=%d blocked=%d, want 5/1 (res=%+v)", res.WouldDispatchable, res.WouldBlocked, res)
	}
	raw, err := os.ReadFile(shadowPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"prompt_ref":"task-a"`, `"working_dir":"/work/bridge"`, `"dispatchable":true`, `"dispatchable":false`, `"prompt_ref_present":false`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("shadow ledger missing %s\n%s", want, raw)
		}
	}
}
