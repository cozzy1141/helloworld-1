package lanequeue

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestSupplyDeriveDispatchIDDedup(t *testing.T) {
	s, _ := testStore(t, 10)
	ctx := context.Background()
	req := EnqueueRequest{Repo: "bridge", Branch: "fix/a", AgentType: "pi", WorkingDir: "/work/bridge", Prompt: "x", TTL: time.Hour}
	a, err := s.Enqueue(ctx, req)
	if err != nil {
		t.Fatalf("enqueue a: %v", err)
	}
	if !strings.HasPrefix(a.Ticket.DispatchID, "supply-") {
		t.Fatalf("dispatch_id=%q want supply- derived", a.Ticket.DispatchID)
	}
	b, err := s.Enqueue(ctx, req)
	if err != nil {
		t.Fatalf("enqueue b: %v", err)
	}
	if !b.Dedup || b.Ticket.TicketID != a.Ticket.TicketID {
		t.Fatalf("same repo+branch must dedup: %+v vs %+v", b, a)
	}
	req.Branch = "fix/b"
	c, err := s.Enqueue(ctx, req)
	if err != nil || c.Dedup || c.Ticket.TicketID == a.Ticket.TicketID {
		t.Fatalf("different branch must be new ticket: %+v err=%v", c, err)
	}
	// explicit dispatch_id still wins (compat)
	req.DispatchID = "explicit-1"
	d, err := s.Enqueue(ctx, req)
	if err != nil || d.Ticket.DispatchID != "explicit-1" {
		t.Fatalf("explicit id: %+v err=%v", d, err)
	}
}

func TestSupplyBatchJSONLBadLineNotFatal(t *testing.T) {
	s, _ := testStore(t, 10)
	in := strings.Join([]string{
		`{"repo":"bridge","branch":"fix/1","marker":"M1","task_class":"infra.x","priority":3,"agent_type":"pi","working_dir":"/work/bridge","prompt_ref":"book1"}`,
		`{"repo":"bridge","branch":"fix/2","task_class":"infra.x","agent_type":"pi","working_dir":"/work/bridge"}`,
		`not-json`,
		`{"repo":"bridge","branch":"fix/1","agent_type":"pi","working_dir":"/work/bridge"}`,
		`{"repo":"bridge","branch":"fix/3","agent_type":"pi","working_dir":"/work/bridge"}`,
		`{"branch":"fix/4","agent_type":"pi","working_dir":"/work/bridge"}`,
	}, "\n")
	res, err := s.EnqueueBatchJSONL(context.Background(), strings.NewReader(in))
	if err != nil {
		t.Fatalf("batch: %v", err)
	}
	if res.Enqueued != 3 || res.Deduped != 1 || res.Failed != 2 {
		t.Fatalf("counts enq=%d dedup=%d failed=%d items=%+v", res.Enqueued, res.Deduped, res.Failed, res.Items)
	}
	if len(res.Items) != 6 {
		t.Fatalf("items=%d want 6 per-line results", len(res.Items))
	}
}
