package lanequeue

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/dispatch"
)

func testStore(t *testing.T, maxDepth int) (*Store, *time.Time) {
	t.Helper()
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	s, err := Open(Options{
		Path: filepath.Join(dir, "q.db"), MaxDepth: maxDepth,
		LedgerPath: filepath.Join(dir, "dispatches.jsonl"),
		Now:        func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s, &now
}

func enqueueTest(t *testing.T, s *Store, id string, priority int) EnqueueResult {
	t.Helper()
	res, err := s.Enqueue(context.Background(), EnqueueRequest{
		DispatchID: id, AgentType: "pi", WorkingDir: "/work/x", Priority: priority,
		Prompt: "do " + id, TTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("Enqueue(%s): %v", id, err)
	}
	return res
}

func TestEnqueueDedupDepthAndView(t *testing.T) {
	s, _ := testStore(t, 2)
	ctx := context.Background()
	a := enqueueTest(t, s, "d-a", 1)
	b := enqueueTest(t, s, "d-b", 5)
	if a.Depth != 1 || b.Depth != 2 {
		t.Fatalf("depths a=%d b=%d", a.Depth, b.Depth)
	}
	dup := enqueueTest(t, s, "d-a", 99)
	if !dup.Dedup || dup.Ticket.TicketID != a.Ticket.TicketID {
		t.Fatalf("dedup = %+v, want original %s", dup, a.Ticket.TicketID)
	}
	_, err := s.Enqueue(ctx, EnqueueRequest{
		DispatchID: "d-c", AgentType: "pi", WorkingDir: "/work/x", TTL: time.Hour,
	})
	var full *QueueFullError
	if !errors.As(err, &full) {
		t.Fatalf("depth cap err = %v, want QueueFullError", err)
	}
	if full.MaxDepth != 2 || full.Depth != 2 {
		t.Fatalf("full = %+v", full)
	}
	stats, err := s.Stats(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if stats.Queued != 2 || stats.Depth != 2 || stats.MaxDepth != 2 {
		t.Fatalf("stats = %+v", stats)
	}
	view, err := ReadView(s.Path(), 10)
	if err != nil {
		t.Fatalf("ReadView: %v", err)
	}
	if view.Stats.Queued != 2 || len(view.Tickets) != 2 {
		t.Fatalf("view = %+v", view)
	}
	if view.Tickets[0].DispatchID != "d-b" {
		t.Fatalf("view order = %s, want d-b", view.Tickets[0].DispatchID)
	}
}

func TestClaimRequeueExpireCancel(t *testing.T) {
	s, now := testStore(t, 10)
	ctx := context.Background()
	a := enqueueTest(t, s, "d-a", 1)
	next, err := s.PeekNext(ctx)
	if err != nil || next == nil || next.TicketID != a.Ticket.TicketID {
		t.Fatalf("PeekNext = %+v, %v", next, err)
	}
	claimed, err := s.ClaimNext(ctx)
	if err != nil || claimed == nil {
		t.Fatalf("ClaimNext: %+v %v", claimed, err)
	}
	if claimed.State != StateGranted || claimed.Attempts != 1 {
		t.Fatalf("claimed = %+v", claimed)
	}
	if _, err := s.PeekNext(ctx); err != nil {
		t.Fatal(err)
	} else if n, _ := s.PeekNext(ctx); n != nil {
		t.Fatalf("peek after claim = %+v", n)
	}
	requeued, err := s.Requeue(ctx, claimed.TicketID, "temporary", time.Minute, false)
	if err != nil {
		t.Fatal(err)
	}
	if requeued.State != StateQueued || requeued.NextAttemptAtMS != now.Add(time.Minute).UnixMilli() {
		t.Fatalf("requeued = %+v", requeued)
	}
	if n, _ := s.PeekNext(ctx); n != nil {
		t.Fatalf("backoff ticket claimed early: %+v", n)
	}
	*now = now.Add(2 * time.Minute)
	claimed, err = s.ClaimNext(ctx)
	if err != nil || claimed == nil {
		t.Fatalf("ClaimNext after backoff: %+v %v", claimed, err)
	}
	if _, err := s.Requeue(ctx, claimed.TicketID, "unknown: ambiguous", 0, true); err != nil {
		t.Fatal(err)
	}
	got, err := s.Get(ctx, claimed.TicketID)
	if err != nil || got.State != StateUnknown {
		t.Fatalf("unknown ticket = %+v %v", got, err)
	}

	// TTL expiry
	c := enqueueTest(t, s, "d-c", 0)
	*now = now.Add(2 * time.Hour)
	expired, err := s.Expire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(expired) != 1 || expired[0].TicketID != c.Ticket.TicketID {
		t.Fatalf("expired = %+v", expired)
	}

	// Cancel a queued ticket.
	d := enqueueTest(t, s, "d-d", 0)
	cancelled, err := s.Cancel(ctx, d.Ticket.TicketID, "test")
	if err != nil {
		t.Fatal(err)
	}
	if cancelled.State != StateCancelled {
		t.Fatalf("cancelled = %+v", cancelled)
	}
	if _, err := s.Cancel(ctx, d.Ticket.TicketID, "again"); err == nil {
		t.Fatal("second cancel should fail")
	}
}

func TestEnqueueRejectsUnfinishedLedgerClaim(t *testing.T) {
	s, _ := testStore(t, 10)
	ev, err := dispatch.Claim(s.LedgerPath(), dispatch.ClaimRequest{
		DispatchID: "d-ledger", ClaimToken: "tok", Agent: "pi", WorkingDir: "/work/x",
		PromptSHA256: "hash", Trace: "test", PID: os.Getpid(),
	})
	if err != nil || ev.Status != dispatch.ClaimStarted {
		t.Fatalf("claim = %+v %v", ev, err)
	}
	_, err = s.Enqueue(context.Background(), EnqueueRequest{
		DispatchID: "d-ledger", AgentType: "pi", WorkingDir: "/work/x", TTL: time.Hour,
	})
	if !errors.Is(err, ErrDispatchConflict) {
		t.Fatalf("err = %v, want ErrDispatchConflict", err)
	}
}

type fakeCapacity struct {
	mu    sync.Mutex
	slots []Slot
	err   error
	reqs  []CapacityRequest
}

func (f *fakeCapacity) FreeSlots(ctx context.Context, req CapacityRequest) ([]Slot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reqs = append(f.reqs, req)
	return append([]Slot(nil), f.slots...), f.err
}

type fakeDispatcher struct {
	mu    sync.Mutex
	reqs  []Request
	res   Result
	err   error
	calls int
}

func (f *fakeDispatcher) Dispatch(ctx context.Context, req Request) (Result, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	f.reqs = append(f.reqs, req)
	return f.res, f.err
}

func TestEngineDispatchAndUnknown(t *testing.T) {
	s, _ := testStore(t, 10)
	dir := t.TempDir()
	ctx := context.Background()
	// WorkingDir is deliberately not required to exist locally: the endpoint
	// resolves it. Enqueue a real dir anyway to keep the test representative.
	okRes, err := s.Enqueue(ctx, EnqueueRequest{
		DispatchID: "d-ok", AgentType: "pi", WorkingDir: dir, TTL: time.Hour,
		Prompt: "run", Priority: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	okID := okRes.Ticket.TicketID
	capacity := &fakeCapacity{slots: []Slot{{Backend: "colab", Free: 1}}}
	disp := &fakeDispatcher{res: Result{ExternalID: "ext-1", Detail: "accepted"}}
	eng := &Engine{Store: s, Dispatcher: disp, Capacity: capacity, MaxBatch: 5}
	res, err := eng.Tick(ctx)
	if err != nil {
		t.Fatalf("Tick: %v", err)
	}
	if len(res.Dispatched) != 1 || disp.calls != 1 {
		t.Fatalf("result = %+v calls=%d", res, disp.calls)
	}
	got, _ := s.Get(ctx, okID)
	if got.State != StateDispatched || got.Backend != "colab" || got.ExternalID != "ext-1" {
		t.Fatalf("ticket = %+v", got)
	}
	if len(disp.reqs) != 1 || disp.reqs[0].Backend != "colab" || disp.reqs[0].ClaimToken == "" {
		t.Fatalf("request = %+v", disp.reqs)
	}
	events, err := dispatch.ReadEvents(s.LedgerPath(), "d-ok")
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]bool{}
	for _, e := range events {
		kinds[e.Kind] = true
	}
	if !kinds[dispatch.KindStarted] || !kinds[dispatch.KindAccepted] {
		t.Fatalf("ledger kinds = %v", kinds)
	}

	// No free capacity: nothing is claimed, ticket stays queued.
	waitRes, err := s.Enqueue(ctx, EnqueueRequest{
		DispatchID: "d-wait", AgentType: "pi", WorkingDir: dir, TTL: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	waitID := waitRes.Ticket.TicketID
	capacity.slots = nil
	res, err = eng.Tick(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Dispatched) != 0 || disp.calls != 1 {
		t.Fatalf("no-capacity tick = %+v calls=%d", res, disp.calls)
	}
	waiting, _ := s.Get(ctx, waitID)
	if waiting.State != StateQueued || waiting.Attempts != 0 {
		t.Fatalf("waiting = %+v, want untouched queued", waiting)
	}

	// Ambiguous endpoint outcome -> unknown, never auto-retry.
	capacity.slots = []Slot{{Backend: "colab", Free: 1}}
	disp.err = fmt.Errorf("%w: timeout", ErrDispatchUnknown)
	res, err = eng.Tick(ctx)
	if err != nil {
		t.Fatal(err)
	}
	got, _ = s.Get(ctx, waitID)
	if got.State != StateUnknown || !strings.Contains(got.LastError, "unknown") {
		t.Fatalf("unknown ticket = %+v", got)
	}
	if res.Failed != 1 {
		t.Fatalf("res = %+v", res)
	}
}

func TestHTTPDispatcher(t *testing.T) {
	t.Setenv("LANEQ_TEST_TOKEN", "s3cret-token")
	var gotAuth, gotIdem string
	var payload dispatchPayload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotIdem = r.Header.Get("Idempotency-Key")
		_ = json.NewDecoder(r.Body).Decode(&payload)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"external_id":"ext-9","detail":"queued"}`)
	}))
	defer srv.Close()
	d := NewHTTPDispatcher(HTTPConfig{URL: srv.URL, TokenEnv: "LANEQ_TEST_TOKEN", Timeout: time.Second})
	if err := d.Check(); err != nil {
		t.Fatal(err)
	}
	res, err := d.Dispatch(context.Background(), Request{
		TicketID: "t1", DispatchID: "d1", ClaimToken: "claim", AgentType: "pi",
		WorkingDir: "/work/x", Prompt: "hello", Backend: "colab",
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.ExternalID != "ext-9" || gotAuth != "Bearer s3cret-token" || gotIdem != "d1" {
		t.Fatalf("res=%+v auth=%q idem=%q", res, gotAuth, gotIdem)
	}
	if payload.Prompt != "hello" || payload.TicketID != "t1" || payload.WorkingDir != "/work/x" {
		t.Fatalf("payload = %+v", payload)
	}

	// fail-closed configuration
	missing := NewHTTPDispatcher(HTTPConfig{TokenEnv: "LANEQ_TEST_TOKEN"})
	if err := missing.Check(); !errors.Is(err, ErrDispatchNotConfigured) {
		t.Fatalf("missing URL err = %v", err)
	}
	noToken := NewHTTPDispatcher(HTTPConfig{URL: srv.URL, TokenEnv: "LANEQ_NO_SUCH_TOKEN"})
	noToken.cfg.Token = ""
	if err := noToken.Check(); !errors.Is(err, ErrDispatchNotConfigured) {
		t.Fatalf("missing token err = %v", err)
	}
	if strings.Contains(fmt.Sprint(noToken.Check()), "s3cret-token") {
		t.Fatal("token leaked in error")
	}

	cases := []struct {
		status int
		body   string
		want   error
	}{
		{http.StatusTooManyRequests, `{}`, nil},
		{http.StatusBadGateway, `{}`, ErrDispatchUnknown},
		{http.StatusRequestTimeout, `{}`, ErrDispatchUnknown},
		{http.StatusBadRequest, `{"error":"bad"}`, ErrDispatchRejected},
	}
	for _, tc := range cases {
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Retry-After", "7")
			w.WriteHeader(tc.status)
			_, _ = io.WriteString(w, tc.body)
		}))
		dd := NewHTTPDispatcher(HTTPConfig{URL: ts.URL, Token: "t", Timeout: time.Second})
		_, err := dd.Dispatch(context.Background(), Request{DispatchID: "d", TicketID: "t"})
		ts.Close()
		if tc.want != nil {
			if !errors.Is(err, tc.want) {
				t.Fatalf("status %d err = %v, want %v", tc.status, err, tc.want)
			}
		} else {
			var rl *RateLimitError
			if !errors.As(err, &rl) || rl.RetryAfter != 7*time.Second {
				t.Fatalf("429 err = %v", err)
			}
		}
	}
}

func TestFreeSessionsAndDefaultPath(t *testing.T) {
	if got := FreeSessions(clientHealth(3, 10, 2, 1)); got != 1 {
		t.Fatalf("FreeSessions = %d, want 1", got)
	}
	if got := FreeSessions(clientHealth(10, 10, 0, 0)); got != 0 {
		t.Fatalf("full FreeSessions = %d", got)
	}
	t.Setenv("BRIDGE_LANE_QUEUE", "/tmp/custom-laneq.db")
	if got := DefaultPath(); got != "/tmp/custom-laneq.db" {
		t.Fatalf("DefaultPath = %q", got)
	}
}

// clientHealth is a tiny constructor so this test does not depend on the
// internal/client package's full literal shape.
func clientHealth(active, max int, queued, free int) (h client.Health) {
	h.Sessions = int64(active)
	h.MaxSessions = max
	h.Queued = queued
	h.FreeSessions = free
	return
}
