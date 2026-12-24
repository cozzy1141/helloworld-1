package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stickland1101/bridge/internal/taskshadow"
)

// S1 真对账:-plan 给了才用 PLAN/JSON 导出作 diff 左侧;没给必须标
// plan_source=authority_self 并堵 can_exit(堵自证)。

func TestResolveShadowPlanSideWithoutPlanIsSelfBlocked(t *testing.T) {
	one := int64(1)
	auth := []taskshadow.Record{{TaskID: "t1", State: "running", Attempts: &one, Epoch: &one}}
	side, err := resolveShadowPlanSide("", auth)
	if err != nil {
		t.Fatal(err)
	}
	if side.Source != taskshadow.PlanSourceAuthoritySelf {
		t.Fatalf("source=%q want %q", side.Source, taskshadow.PlanSourceAuthoritySelf)
	}
	if len(side.Left) != 1 || side.Left[0].TaskID != "t1" {
		t.Fatalf("left=%+v want authority records", side.Left)
	}
	found := false
	for _, b := range side.ExtraBlock {
		if b == taskshadow.PlanSourceAuthoritySelfBlocker {
			found = true
		}
	}
	if !found {
		t.Fatalf("extra blockers=%v want %s", side.ExtraBlock, taskshadow.PlanSourceAuthoritySelfBlocker)
	}
}

func TestResolveShadowPlanSideWithPlanFile(t *testing.T) {
	plan := filepath.Join(t.TempDir(), "PLAN.md")
	body := "- [ ] task one — state=running task_id=t1 epoch=1 attempts=1 owner=o1\n" +
		"- [ ] task two — state=queued task_id=t2 epoch=0 attempts=0 owner=o1\n"
	if err := os.WriteFile(plan, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	one := int64(1)
	auth := []taskshadow.Record{{TaskID: "t1", State: "running", Attempts: &one, Epoch: &one}}
	side, err := resolveShadowPlanSide(plan, auth)
	if err != nil {
		t.Fatal(err)
	}
	if side.Source != "plan_file" || side.Path != plan || side.Digest == "" {
		t.Fatalf("side=%+v want plan_file with path+digest", side)
	}
	if len(side.Left) != 2 || len(side.ExtraBlock) != 0 {
		t.Fatalf("left=%+v blockers=%v want 2 plan records, no blocker", side.Left, side.ExtraBlock)
	}
	if side.Digest != taskshadow.DigestRecords(side.Left) {
		t.Fatal("digest must be DigestRecords(left)")
	}
	// PLAN 与 authority 不一致时 diff 必须报出来(真对账,不是自证)。
	rep := taskshadow.Diff(side.Left, auth)
	if rep.OK || rep.OnlyInPlan != 1 {
		t.Fatalf("diff=%+v want only_in_plan=1", rep)
	}
}

func TestResolveShadowPlanSideMissingPlanIsError(t *testing.T) {
	if _, err := resolveShadowPlanSide(filepath.Join(t.TempDir(), "nope.md"), nil); err == nil {
		t.Fatal("missing -plan file must be an error, never silent self-diff")
	}
}
