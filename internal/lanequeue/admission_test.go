package lanequeue

import (
	"context"
	"strings"
	"testing"
	"time"
)

func admTicket(id, class string, priority int, enqueuedMS int64) Ticket {
	return Ticket{
		TicketID: "lq-" + id, DispatchID: id, TaskClass: class,
		Priority: priority, EnqueuedAtMS: enqueuedMS, State: StateQueued,
	}
}

func decisionByID(ds []AdmissionDecision) map[string]AdmissionDecision {
	out := map[string]AdmissionDecision{}
	for _, d := range ds {
		out[d.DispatchID] = d
	}
	return out
}

func TestAdmissionCategoryOf(t *testing.T) {
	cases := map[string]AdmissionCategory{
		"cred.rotate":    CategoryCred,
		"cred":           CategoryCred,
		"infra.spawn":    CategoryInfra,
		"INFRA.Queue":    CategoryInfra,
		"okx.strategy":   CategoryOKX,
		"project.newapi": CategoryProject,
		"backtest.gate":  CategoryUnknown,
		"":               CategoryUnknown,
		"credx.foo":      CategoryUnknown,
	}
	for class, want := range cases {
		if got := CategoryOf(class); got != want {
			t.Errorf("CategoryOf(%q) = %q, want %q", class, got, want)
		}
	}
}

func TestAdmissionModeParse(t *testing.T) {
	if got := ParseAdmissionMode(""); got != AdmissionAudit {
		t.Errorf("empty mode = %q, want audit (default)", got)
	}
	if got := ParseAdmissionMode("enforce"); got != AdmissionEnforce {
		t.Errorf("enforce mode = %q", got)
	}
	if got := ParseAdmissionMode(" OFF "); got != AdmissionOff {
		t.Errorf("off mode = %q", got)
	}
	// A typo must never silently enforce or silently disable auditing.
	if got := ParseAdmissionMode("enforc"); got != AdmissionAudit {
		t.Errorf("invalid mode = %q, want audit fallback", got)
	}
}

func TestDecideAdmission(t *testing.T) {
	now := time.Date(2026, 12, 24, 16, 0, 0, 0, time.UTC)
	fresh := now.Add(-time.Minute).UnixMilli()
	aged := now.Add(-3 * time.Hour).UnixMilli()

	t.Run("infra backlog project does not claim first", func(t *testing.T) {
		// limit=6: infra half = 3. Three infra queued, infra active 0,
		// so the high-priority project ticket is skipped this tick and
		// infra tickets lead the claim order.
		ready := []Ticket{
			admTicket("proj-1", "project.newapi", 100, fresh),
			admTicket("infra-1", "infra.spawn", 0, fresh),
			admTicket("infra-2", "infra.queue", 0, fresh+1),
			admTicket("infra-3", "infra.cred", 0, fresh+2),
		}
		ds := DecideAdmission(ready, nil, 6, now)
		if len(ds) != 4 || ds[0].DispatchID != "infra-1" {
			t.Fatalf("decisions = %+v, want infra first", ds)
		}
		byID := decisionByID(ds)
		if byID["proj-1"].Admit || byID["proj-1"].Reason != AdmissionSkipInfraHalf {
			t.Fatalf("proj-1 = %+v, want skip %s", byID["proj-1"], AdmissionSkipInfraHalf)
		}
		for _, id := range []string{"infra-1", "infra-2", "infra-3"} {
			if !byID[id].Admit {
				t.Fatalf("%s = %+v, want admit", id, byID[id])
			}
		}
	})

	t.Run("infra queued below half project skips whole tick", func(t *testing.T) {
		// Snapshot rule: infra queued AND infra active below half means
		// non-infra skips this tick, even if infra supply is only one
		// ticket. Next tick (infra active, none queued) project fills.
		ready := []Ticket{
			admTicket("proj-1", "project.newapi", 100, fresh),
			admTicket("infra-1", "infra.spawn", 0, fresh),
		}
		byID := decisionByID(DecideAdmission(ready, nil, 6, now))
		if !byID["infra-1"].Admit {
			t.Fatalf("infra-1 = %+v, want admit", byID["infra-1"])
		}
		if byID["proj-1"].Admit || byID["proj-1"].Reason != AdmissionSkipInfraHalf {
			t.Fatalf("proj-1 = %+v, want skip %s", byID["proj-1"], AdmissionSkipInfraHalf)
		}
		next := decisionByID(DecideAdmission(
			[]Ticket{admTicket("proj-1", "project.newapi", 100, fresh)},
			map[AdmissionCategory]int{CategoryInfra: 1}, 6, now))
		if !next["proj-1"].Admit {
			t.Fatalf("next tick proj-1 = %+v, want admit (no infra queued)", next["proj-1"])
		}
	})

	t.Run("okx third cap leaves okx queued infra continues", func(t *testing.T) {
		// limit=6: okx cap = ceil(6/3) = 2. One okx already active, so
		// only one more okx admits; the rest stay queued while infra
		// (ranked ahead) still admits.
		ready := []Ticket{
			admTicket("okx-1", "okx.crawl", 50, fresh),
			admTicket("okx-2", "okx.complete", 49, fresh+1),
			admTicket("okx-3", "okx.validate", 48, fresh+2),
			admTicket("infra-1", "infra.spawn", 0, fresh),
		}
		active := map[AdmissionCategory]int{CategoryOKX: 1, CategoryInfra: 3}
		byID := decisionByID(DecideAdmission(ready, active, 6, now))
		if !byID["infra-1"].Admit {
			t.Fatalf("infra-1 = %+v, want admit", byID["infra-1"])
		}
		if !byID["okx-1"].Admit {
			t.Fatalf("okx-1 = %+v, want admit (fills to cap 2)", byID["okx-1"])
		}
		for _, id := range []string{"okx-2", "okx-3"} {
			if byID[id].Admit || byID[id].Reason != AdmissionSkipOKXThird {
				t.Fatalf("%s = %+v, want skip %s", id, byID[id], AdmissionSkipOKXThird)
			}
		}
	})

	t.Run("cred beats high priority project and infra half", func(t *testing.T) {
		ready := []Ticket{
			admTicket("proj-1", "project.newapi", 100, fresh),
			admTicket("infra-1", "infra.spawn", 90, fresh),
			admTicket("cred-1", "cred.rotate", -5, fresh),
		}
		ds := DecideAdmission(ready, nil, 6, now)
		if ds[0].DispatchID != "cred-1" || !ds[0].Admit {
			t.Fatalf("decisions = %+v, want cred-1 first admitted", ds)
		}
	})

	t.Run("aging lifts one rank but never over cred", func(t *testing.T) {
		ready := []Ticket{
			admTicket("proj-fresh", "project.newapi", 100, fresh),
			admTicket("proj-aged", "project.oneagent", 0, aged),
			admTicket("infra-aged", "infra.spawn", 0, aged),
			admTicket("cred-1", "cred.rotate", -5, fresh),
		}
		ds := DecideAdmission(ready, map[AdmissionCategory]int{CategoryInfra: 3}, 6, now)
		order := []string{ds[0].DispatchID, ds[1].DispatchID, ds[2].DispatchID, ds[3].DispatchID}
		want := []string{"cred-1", "infra-aged", "proj-aged", "proj-fresh"}
		for i := range want {
			if order[i] != want[i] {
				t.Fatalf("order = %v, want %v (decisions %+v)", order, want, ds)
			}
		}
		byID := decisionByID(ds)
		if !byID["proj-aged"].Aged || byID["proj-aged"].Rank >= byID["proj-fresh"].Rank {
			t.Fatalf("proj-aged = %+v vs proj-fresh = %+v, want aged rank lift", byID["proj-aged"], byID["proj-fresh"])
		}
		if byID["infra-aged"].Rank <= byID["cred-1"].Rank {
			t.Fatalf("infra-aged rank %d must stay below cred rank %d", byID["infra-aged"].Rank, byID["cred-1"].Rank)
		}
	})

	t.Run("limit zero does not truncate composition", func(t *testing.T) {
		// 0 = unlimited: no finite cap is invented, every ticket admits
		// (rank order still applies).
		ready := []Ticket{
			admTicket("okx-1", "okx.crawl", 0, fresh),
			admTicket("okx-2", "okx.crawl", 0, fresh+1),
			admTicket("okx-3", "okx.crawl", 0, fresh+2),
			admTicket("proj-1", "project.newapi", 100, fresh),
			admTicket("infra-1", "infra.spawn", 0, fresh),
		}
		ds := DecideAdmission(ready, map[AdmissionCategory]int{CategoryOKX: 9}, 0, now)
		for _, d := range ds {
			if !d.Admit {
				t.Fatalf("limit=0 decision = %+v, want all admit", d)
			}
		}
		if ds[0].DispatchID != "infra-1" {
			t.Fatalf("limit=0 order = %+v, want infra first", ds)
		}
	})

	t.Run("unknown class ranks as project", func(t *testing.T) {
		ready := []Ticket{
			admTicket("misc-1", "backtest.gate", 100, fresh),
			admTicket("infra-1", "infra.spawn", 0, fresh),
			admTicket("infra-2", "infra.queue", 0, fresh+1),
			admTicket("infra-3", "infra.cred", 0, fresh+2),
		}
		byID := decisionByID(DecideAdmission(ready, nil, 6, now))
		if byID["misc-1"].Category != CategoryUnknown {
			t.Fatalf("misc-1 category = %q, want unknown", byID["misc-1"].Category)
		}
		if byID["misc-1"].Admit || byID["misc-1"].Reason != AdmissionSkipInfraHalf {
			t.Fatalf("misc-1 = %+v, want infra-half skip like project", byID["misc-1"])
		}
	})
}

type recordingDispatcher struct {
	order []string
}

func (d *recordingDispatcher) Dispatch(ctx context.Context, req Request) (Result, error) {
	d.order = append(d.order, req.DispatchID)
	return Result{ExternalID: "ext-" + req.DispatchID, Detail: "ok"}, nil
}

func enqueueClass(t *testing.T, s *Store, id, class string, priority int) {
	t.Helper()
	if _, err := s.Enqueue(context.Background(), EnqueueRequest{
		DispatchID: id, AgentType: "pi", WorkingDir: "/work/x",
		TTL: time.Hour, TaskClass: class, Priority: priority, Prompt: "do " + id,
	}); err != nil {
		t.Fatalf("Enqueue(%s): %v", id, err)
	}
}

func admissionEngine(s *Store, now *time.Time, disp Dispatcher) *Engine {
	return &Engine{
		Store: s, Dispatcher: disp,
		Capacity: staticCapacity{slots: []Slot{{Backend: "b1", Free: 10}}},
		Now:      func() time.Time { return *now },
	}
}

func TestEngineAdmissionAuditDoesNotChangeDispatch(t *testing.T) {
	t.Setenv("BRIDGE_LANE_ADMISSION", "audit")
	s, now := testStore(t, 0)
	ctx := context.Background()
	if _, err := s.SetSlotPolicy(ctx, SlotPolicy{Target: 6, Desired: 6, Min: 1}); err != nil {
		t.Fatal(err)
	}
	enqueueClass(t, s, "proj-1", "project.newapi", 100)
	enqueueClass(t, s, "infra-1", "infra.spawn", 0)
	enqueueClass(t, s, "infra-2", "infra.queue", 0)
	enqueueClass(t, s, "infra-3", "infra.cred", 0)
	disp := &recordingDispatcher{}
	res, err := admissionEngine(s, now, disp).Tick(ctx)
	if err != nil {
		t.Fatalf("Tick: %v", err)
	}
	// Audit must not change dispatch: old priority order claims proj-1 first.
	if len(disp.order) == 0 || disp.order[0] != "proj-1" {
		t.Fatalf("audit dispatch order = %v, want proj-1 first (unchanged)", disp.order)
	}
	if res.Admission == nil || res.Admission.Mode != AdmissionAudit {
		t.Fatalf("tick admission summary = %+v, want audit mode", res.Admission)
	}
	foundSkip := false
	for _, d := range res.Admission.Skipped {
		if d.DispatchID == "proj-1" && d.Reason == AdmissionSkipInfraHalf {
			foundSkip = true
		}
	}
	if !foundSkip {
		t.Fatalf("audit skipped = %+v, want proj-1 infra-half would-skip", res.Admission.Skipped)
	}
	// The would-skip decision is observable in the existing events table.
	proj, err := s.Get(ctx, "proj-1")
	if err != nil {
		t.Fatal(err)
	}
	events, err := s.Events(ctx, proj.TicketID)
	if err != nil {
		t.Fatal(err)
	}
	foundEvent := false
	for _, e := range events {
		if e.Kind == EventAdmissionDecision && strings.Contains(e.Detail, AdmissionSkipInfraHalf) {
			foundEvent = true
		}
	}
	if !foundEvent {
		t.Fatalf("proj-1 events = %+v, want admission decision event", events)
	}
}

func TestEngineAdmissionEnforceSkipsAndReorders(t *testing.T) {
	t.Setenv("BRIDGE_LANE_ADMISSION", "enforce")
	s, now := testStore(t, 0)
	ctx := context.Background()
	if _, err := s.SetSlotPolicy(ctx, SlotPolicy{Target: 6, Desired: 6, Min: 1}); err != nil {
		t.Fatal(err)
	}
	enqueueClass(t, s, "proj-1", "project.newapi", 100)
	enqueueClass(t, s, "infra-1", "infra.spawn", 0)
	enqueueClass(t, s, "infra-2", "infra.queue", 0)
	enqueueClass(t, s, "infra-3", "infra.cred", 0)
	enqueueClass(t, s, "okx-1", "okx.crawl", 90)
	enqueueClass(t, s, "okx-2", "okx.complete", 89)
	enqueueClass(t, s, "okx-3", "okx.validate", 88)
	disp := &recordingDispatcher{}
	engine := admissionEngine(s, now, disp)
	res, err := engine.Tick(ctx)
	if err != nil {
		t.Fatalf("Tick: %v", err)
	}
	// Tick 1: infra queued with infra active 0 < half(6)=3, so only the
	// three infra tickets claim (despite lower priority); project and
	// okx skip the whole tick and stay queued.
	if len(disp.order) != 3 {
		t.Fatalf("enforce tick1 dispatch order = %v, want only 3 infra", disp.order)
	}
	for _, id := range disp.order {
		if !strings.HasPrefix(id, "infra-") {
			t.Fatalf("enforce tick1 dispatch order = %v, want infra only", disp.order)
		}
	}
	for _, id := range []string{"proj-1", "okx-1", "okx-2", "okx-3"} {
		got, err := s.Get(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if got.State != StateQueued {
			t.Fatalf("tick1 %s state = %s, want queued (infra-half skip)", id, got.State)
		}
	}
	if res.Admission == nil || res.Admission.Mode != AdmissionEnforce {
		t.Fatalf("tick admission summary = %+v, want enforce mode", res.Admission)
	}
	foundSkip := false
	for _, d := range res.Admission.Skipped {
		if d.DispatchID == "proj-1" && d.Reason == AdmissionSkipInfraHalf {
			foundSkip = true
		}
	}
	if !foundSkip {
		t.Fatalf("enforce tick1 skipped = %+v, want proj-1 infra-half skip", res.Admission.Skipped)
	}

	// Tick 2: infra active is now at the half and none is queued, so
	// okx admits up to ceil(6/3)=2 and project fills; okx-3 stays
	// queued on the okx-third cap while slots remain.
	disp.order = nil
	res2, err := engine.Tick(ctx)
	if err != nil {
		t.Fatalf("Tick2: %v", err)
	}
	if len(disp.order) != 3 {
		t.Fatalf("enforce tick2 dispatch order = %v, want okx-1, okx-2, proj-1", disp.order)
	}
	okx3, err := s.Get(ctx, "okx-3")
	if err != nil {
		t.Fatal(err)
	}
	if okx3.State != StateQueued {
		t.Fatalf("okx-3 state = %s, want queued (okx third cap)", okx3.State)
	}
	foundSkip = false
	for _, d := range res2.Admission.Skipped {
		if d.DispatchID == "okx-3" && d.Reason == AdmissionSkipOKXThird {
			foundSkip = true
		}
	}
	if !foundSkip {
		t.Fatalf("enforce tick2 skipped = %+v, want okx-3 okx-third skip", res2.Admission.Skipped)
	}
}

func TestEngineAdmissionOffIsLegacy(t *testing.T) {
	t.Setenv("BRIDGE_LANE_ADMISSION", "off")
	s, now := testStore(t, 0)
	ctx := context.Background()
	if _, err := s.SetSlotPolicy(ctx, SlotPolicy{Target: 6, Desired: 6, Min: 1}); err != nil {
		t.Fatal(err)
	}
	enqueueClass(t, s, "proj-1", "project.newapi", 100)
	enqueueClass(t, s, "infra-1", "infra.spawn", 0)
	disp := &recordingDispatcher{}
	res, err := admissionEngine(s, now, disp).Tick(ctx)
	if err != nil {
		t.Fatalf("Tick: %v", err)
	}
	if len(disp.order) != 2 || disp.order[0] != "proj-1" {
		t.Fatalf("off dispatch order = %v, want legacy priority order", disp.order)
	}
	if res.Admission != nil {
		t.Fatalf("off admission summary = %+v, want nil", res.Admission)
	}
	proj, err := s.Get(ctx, "proj-1")
	if err != nil {
		t.Fatal(err)
	}
	events, err := s.Events(ctx, proj.TicketID)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range events {
		if e.Kind == EventAdmissionDecision {
			t.Fatalf("off mode wrote admission event %+v, want none", e)
		}
	}
}
