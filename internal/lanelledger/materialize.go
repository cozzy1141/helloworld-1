package lanelledger

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/dispatch"
	"github.com/stickland1101/bridge/internal/lanequeue"
	"github.com/stickland1101/bridge/internal/mailbox"
)

// materializeQueueBindings writes the observed queue and binding rows into the
// unified DB. It is the owner-side real writer for lane_queue/lane_bindings:
// the queue adapter in internal/lanequeue remains a shadow mirror, so without
// this pass those tables stay empty even while lanes/lane_events grow.
//
// Sources are materialized into the existing unified tables using the existing
// bridgedb/mailbox APIs:
//   - legacy lane-queue tickets (read-only compatibility source) -> lane_queue
//   - dispatch ledger claims/terminal events -> lane_queue
//   - every reconciled lane with no queue row yet -> lane_queue snapshot
//   - every reconciled lane -> lane_bindings (idempotent lease binding)
func (l *Ledger) materializeQueueBindings(ctx context.Context, opts ReconcileOptions, lanes []Lane, rows []ReconcileRow) []string {
	var errs []string
	addErr := func(format string, args ...any) {
		errs = append(errs, "materialize "+fmt.Sprintf(format, args...))
	}

	// Legacy queue first: its ticket/dispatch identity is authoritative over
	// dispatch-ledger fallback snapshots when both exist.
	if strings.TrimSpace(opts.LegacyQueueDB) != "" {
		view, err := lanequeue.ReadView(opts.LegacyQueueDB, 100000)
		if err != nil {
			addErr("legacy queue %s: %v", opts.LegacyQueueDB, err)
		} else if view != nil && !view.Missing {
			for _, t := range view.Tickets {
				if err := l.upsertMirrorTicket(ctx, lanequeue.UnifiedLaneTicketForExport(t)); err != nil {
					addErr("legacy ticket %s: %v", t.TicketID, err)
				}
			}
		}
	}

	dispatchRows, dispatchErr := scanDispatchQueue(opts.DispatchLedger)
	if dispatchErr != nil {
		addErr("dispatch ledger %s: %v", opts.DispatchLedger, dispatchErr)
	}
	for _, q := range dispatchRows {
		in := bridgedb.LaneTicket{
			TicketID: q.ticketID(), DispatchID: q.DispatchID, LaneID: q.LaneID,
			AgentType: q.Agent, WorkingDir: q.WorkingDir, PayloadJSON: q.payloadJSON(),
			State: q.State, Backend: q.Backend, Attempts: q.Attempts, Epoch: int64(q.Attempts),
			MaxAttempts: lanequeue.DefaultMaxAttempts,
			EnqueuedAt:  q.EnqueuedAt, UpdatedAt: q.UpdatedAt,
			DispatchedAt: q.DispatchedAt, FinishedAt: q.FinishedAt,
		}
		if err := l.upsertMirrorTicket(ctx, in); err != nil {
			addErr("dispatch ticket %s: %v", q.DispatchID, err)
		}
	}

	// Fallback for a rotated/missing dispatch ledger or for lanes registered
	// from inbox/tasks/codeg without a dispatch_id: every reconciled lane gets a
	// real queue snapshot row. Lanes without a dispatch identity use a stable,
	// namespaced synthetic id so repeated ticks stay idempotent and never
	// collide with real dispatch ids. Snapshots are derived data: refresh them
	// from the lane on every tick and drop them once a real identity appears.
	for _, lane := range lanes {
		laneID := strings.TrimSpace(lane.LaneID)
		if laneID == "" {
			continue
		}
		realDispatch := strings.TrimSpace(lane.DispatchID)
		// A real queue row supersedes the derived snapshot even when it was
		// materialized earlier in this pass (dispatch/legacy source) or when
		// the lane's dispatch_id has not caught up yet. Check this before any
		// early continue so stale lane-snapshot rows are always cleaned up.
		hasReal, err := l.laneHasQueueRow(ctx, laneID)
		if err != nil {
			addErr("lookup lane queue %s: %v", laneID, err)
			continue
		}
		if hasReal {
			if _, derr := l.store.DeleteLaneSnapshots(ctx, laneID); derr != nil {
				addErr("delete lane queue snapshot %s: %v", laneID, derr)
			}
			continue
		}
		d := realDispatch
		if d == "" {
			d = laneSnapshotDispatchID(laneID)
		}
		existing, err := l.store.GetLaneTicket(ctx, d)
		if err == nil {
			// A snapshot mirrors its lane: keep it current instead of freezing
			// the state/depth recorded on the first tick.
			if bridgedb.IsLaneSnapshotDispatchID(existing.DispatchID) {
				if rerr := l.refreshLaneSnapshot(ctx, lane, existing); rerr != nil {
					addErr("refresh lane queue snapshot %s: %v", laneID, rerr)
				}
				continue
			}
			// A real row already exists under its dispatch identity; any old
			// synthetic projection for the lane is stale.
			if _, derr := l.store.DeleteLaneSnapshots(ctx, laneID); derr != nil {
				addErr("delete lane queue snapshot %s: %v", laneID, derr)
			}
			continue
		}
		if !errors.Is(err, bridgedb.ErrNotFound) {
			addErr("lookup queue %s: %v", d, err)
			continue
		}
		if realDispatch != "" {
			// A real dispatch identity supersedes the derived snapshot; keeping
			// it would leave a stale lane row and block the real ticket below.
			if _, derr := l.store.DeleteLaneSnapshots(ctx, laneID); derr != nil {
				addErr("delete lane queue snapshot %s: %v", laneID, derr)
				continue
			}
		}
		ticketID := strings.TrimSpace(lane.TicketID)
		if ticketID == "" {
			ticketID = dispatchTicketID(d)
		}
		if err := l.upsertMirrorTicket(ctx, queueTicketForLane(lane, ticketID, d)); err != nil {
			addErr("lane queue snapshot %s: %v", laneID, err)
		}
	}

	rowByLane := make(map[string]ReconcileRow, len(rows))
	for _, row := range rows {
		rowByLane[row.LaneID] = row
	}
	mb, err := mailbox.Open(ctx, mailbox.Options{DB: l.store, Role: "reconciler-owner", Now: func() time.Time { return opts.Now }})
	if err != nil {
		addErr("open mailbox: %v", err)
		return errs
	}
	defer mb.Close()
	for _, lane := range lanes {
		laneID := strings.TrimSpace(lane.LaneID)
		if laneID == "" {
			continue
		}
		var row *ReconcileRow
		if r, ok := rowByLane[laneID]; ok {
			row = &r
		}
		leaseID := bindingLeaseID(lane, row)
		sessionID := safeBindingText(lane.SessionID, 256)
		existing, found, err := mb.LookupBinding(ctx, laneID)
		if err != nil {
			addErr("lookup binding %s: %v", laneID, err)
			continue
		}
		if found && existing.LeaseID == leaseID && (sessionID == "" || existing.SessionID == sessionID) {
			continue
		}
		if _, err := mb.BindLane(ctx, mailbox.Binding{
			LaneID: laneID, LeaseID: leaseID, SessionID: sessionID,
		}); err != nil {
			addErr("bind lane %s: %v", laneID, err)
		}
	}
	return errs
}

// laneHasQueueRow reports whether lane_queue already has a real (non-snapshot)
// row for the lane. It prevents duplicate queue rows and lets materialization
// delete stale synthetic projections once a real identity exists.
func (l *Ledger) laneHasQueueRow(ctx context.Context, laneID string) (bool, error) {
	var n int
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM lane_queue WHERE lane_id=? AND instr(dispatch_id, ?) <> 1`,
		laneID, bridgedb.LaneSnapshotDispatchPrefix).Scan(&n); err != nil {
		return false, err
	}
	return n > 0, nil
}

// laneSnapshotDispatchID returns a stable synthetic dispatch identity for a
// lane that has never had a real dispatch_id. The prefix keeps it disjoint
// from real dispatch ids.
func laneSnapshotDispatchID(laneID string) string {
	id := bridgedb.LaneSnapshotDispatchPrefix + laneID
	if len(id) <= 512 {
		return id
	}
	sum := sha256.Sum256([]byte(laneID))
	return bridgedb.LaneSnapshotDispatchPrefix + hex.EncodeToString(sum[:24])
}

// queueTicketForLane maps a reconciled lane onto the lane_queue row shape. The
// same mapping creates and refreshes the derived snapshot.
func queueTicketForLane(lane Lane, ticketID, dispatchID string) bridgedb.LaneTicket {
	payload, _ := json.Marshal(map[string]any{
		"legacy": "lanes", "external_id": lane.ExternalID,
	})
	return bridgedb.LaneTicket{
		TicketID: ticketID, DispatchID: dispatchID, LaneID: strings.TrimSpace(lane.LaneID),
		WorkingDir: lane.Folder, PayloadJSON: string(payload),
		State: queueStateFromLane(lane.State), Backend: "",
		MaxAttempts:  lanequeue.DefaultMaxAttempts,
		EnqueuedAt:   firstPositive(lane.QueuedAt, lane.CreatedAt),
		UpdatedAt:    firstPositive(lane.UpdatedAt, lane.CreatedAt),
		DispatchedAt: lane.DispatchedAt,
		FinishedAt:   firstPositive(lane.FinishedAt, lane.SettledAt),
	}
}

// refreshLaneSnapshot keeps a derived snapshot aligned with its lane. The row
// is not a ticket, so a state correction must win even if the lane timestamp
// did not advance; updated_at stays monotonic for the upsert guard.
func (l *Ledger) refreshLaneSnapshot(ctx context.Context, lane Lane, existing bridgedb.LaneTicket) error {
	in := queueTicketForLane(lane, existing.TicketID, existing.DispatchID)
	if in.State == existing.State && in.WorkingDir == existing.WorkingDir &&
		in.PayloadJSON == existing.PayloadJSON && in.EnqueuedAt == existing.EnqueuedAt &&
		in.DispatchedAt == existing.DispatchedAt && in.FinishedAt == existing.FinishedAt {
		return nil
	}
	if in.UpdatedAt <= existing.UpdatedAt {
		in.UpdatedAt = existing.UpdatedAt + 1
	}
	_, err := l.store.UpsertLaneTicket(ctx, in)
	return err
}

// upsertMirrorTicket writes a legacy-mirror snapshot without ever clobbering
// native queue rows (EnqueueLane owns those). Existing mirror rows keep their
// ticket_id/dispatch_id pair so UNIQUE(dispatch_id) stays stable across
// restarts and across legacy/dispatch source ordering.
func (l *Ledger) upsertMirrorTicket(ctx context.Context, in bridgedb.LaneTicket) error {
	in.TicketID = strings.TrimSpace(in.TicketID)
	in.DispatchID = strings.TrimSpace(in.DispatchID)
	if in.TicketID == "" || in.DispatchID == "" {
		return nil
	}
	existing, err := l.store.GetLaneTicket(ctx, in.TicketID)
	if errors.Is(err, bridgedb.ErrNotFound) {
		existing, err = l.store.GetLaneTicket(ctx, in.DispatchID)
	}
	if err == nil {
		if existing.Authority != bridgedb.LaneAuthorityLegacyMirror {
			return nil
		}
		in.TicketID = existing.TicketID
		in.DispatchID = existing.DispatchID
	} else if !errors.Is(err, bridgedb.ErrNotFound) {
		return err
	}
	_, err = l.store.UpsertLaneTicket(ctx, in)
	if errors.Is(err, bridgedb.ErrConflict) {
		again, gerr := l.store.GetLaneTicket(ctx, in.TicketID)
		if gerr == nil && again.Authority != bridgedb.LaneAuthorityLegacyMirror {
			return nil
		}
		return err
	}
	return err
}

func dispatchTicketID(dispatchID string) string {
	if len(dispatchID) <= 256 {
		return dispatchID
	}
	sum := sha256.Sum256([]byte(dispatchID))
	return "dispatch:" + hex.EncodeToString(sum[:24])
}

func hashStable(prefix, value string) string {
	sum := sha256.Sum256([]byte(value))
	return prefix + hex.EncodeToString(sum[:24])
}

func firstPositive(vals ...int64) int64 {
	for _, v := range vals {
		if v > 0 {
			return v
		}
	}
	return 0
}

func queueStateFromLane(state string) string {
	switch CanonicalState(state) {
	case StateQueued:
		return lanequeue.StateQueued
	case StateDispatching, StateRunning, StateStalled, StateBlocked:
		return lanequeue.StateDispatched
	case StateSettled, StateMerged, StateDeployed:
		return lanequeue.StateCompleted
	case StateAbandoned:
		return lanequeue.StateCancelled
	case "completed":
		return lanequeue.StateCompleted
	case "cancelled":
		return lanequeue.StateCancelled
	case "failed":
		return lanequeue.StateFailed
	default:
		return lanequeue.StateUnknown
	}
}

func safeBindingText(v string, max int) string {
	v = strings.TrimSpace(v)
	if v == "" || len(v) > max || strings.ContainsAny(v, "\x00\r\n") {
		return ""
	}
	return v
}

func bindingLeaseID(lane Lane, row *ReconcileRow) string {
	var candidates []string
	candidates = append(candidates, laneMetadataString(lane, "lease_id"))
	if row != nil {
		candidates = append(candidates, row.Lease)
	}
	candidates = append(candidates, laneMetadataString(lane, "lease_host", "lease"))
	for _, c := range candidates {
		if s := safeBindingText(c, 256); s != "" {
			return s
		}
	}
	if s := safeBindingText("reconciler-owner:"+lane.LaneID, 256); s != "" {
		return s
	}
	return hashStable("reconciler-owner:", lane.LaneID)
}

type dispatchQueueRow struct {
	DispatchID   string
	LaneID       string
	ExternalID   string
	Agent        string
	WorkingDir   string
	Backend      string
	PromptSHA256 string
	State        string
	Attempts     int
	EnqueuedAt   int64
	UpdatedAt    int64
	DispatchedAt int64
	FinishedAt   int64
}

func (q dispatchQueueRow) ticketID() string { return dispatchTicketID(q.DispatchID) }

func (q dispatchQueueRow) payloadJSON() string {
	payload, _ := json.Marshal(map[string]any{
		"legacy": "dispatch_ledger", "external_id": q.ExternalID,
		"prompt_sha256": q.PromptSHA256,
	})
	return string(payload)
}

type dispatchQueueAcc struct {
	row        dispatchQueueRow
	firstAt    int64
	lastAt     int64
	stateAt    int64
	stateSeq   int
	hasState   bool
	startedAt  int64
	finishedAt int64
	laneAt     int64
	laneSeq    int
	fieldAt    map[string]int64
	fieldSeq   map[string]int
}

func dispatchQueueState(kind string) string {
	switch kind {
	case dispatch.KindStarted, dispatch.KindAccepted, dispatch.KindTurnRetry,
		dispatch.KindAsk, dispatch.KindAskClosed:
		return lanequeue.StateDispatched
	case dispatch.KindReceipt, dispatch.KindTurnEnd, dispatch.KindSettled:
		return lanequeue.StateCompleted
	case dispatch.KindAbandoned:
		return lanequeue.StateCancelled
	case dispatch.KindUnknown:
		return lanequeue.StateUnknown
	default:
		return ""
	}
}

func scanDispatchQueue(path string) ([]dispatchQueueRow, error) {
	if strings.TrimSpace(path) == "" {
		return nil, nil
	}
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	defer f.Close()
	accs := map[string]*dispatchQueueAcc{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64<<10), 8<<20)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var e dispatch.Event
		if json.Unmarshal([]byte(line), &e) != nil {
			continue
		}
		did := strings.TrimSpace(e.DispatchID)
		if did == "" {
			continue
		}
		a := accs[did]
		if a == nil {
			a = &dispatchQueueAcc{
				row:     dispatchQueueRow{DispatchID: did},
				fieldAt: map[string]int64{}, fieldSeq: map[string]int{},
			}
			accs[did] = a
		}
		ts := e.TsMS
		if ts > 0 && (a.firstAt == 0 || ts < a.firstAt) {
			a.firstAt = ts
		}
		if ts > a.lastAt {
			a.lastAt = ts
		}
		if e.Attempt > a.row.Attempts {
			a.row.Attempts = e.Attempt
		}
		newer := func(at int64, seq int, prevAt int64, prevSeq int) bool {
			return at > prevAt || (at == prevAt && seq >= prevSeq)
		}
		if laneID := strings.TrimSpace(e.LaneID); laneID != "" && newer(ts, e.Seq, a.laneAt, a.laneSeq) {
			a.row.LaneID = laneID
			a.laneAt, a.laneSeq = ts, e.Seq
		}
		setField := func(key, val string) {
			if strings.TrimSpace(val) == "" {
				return
			}
			if newer(ts, e.Seq, a.fieldAt[key], a.fieldSeq[key]) {
				a.fieldAt[key], a.fieldSeq[key] = ts, e.Seq
				switch key {
				case "external":
					a.row.ExternalID = val
				case "agent":
					a.row.Agent = val
				case "working_dir":
					a.row.WorkingDir = val
				case "backend":
					a.row.Backend = val
				case "prompt_sha256":
					a.row.PromptSHA256 = val
				}
			}
		}
		setField("external", e.ExternalID)
		setField("agent", e.Agent)
		setField("working_dir", e.WorkingDir)
		setField("backend", e.Backend)
		setField("prompt_sha256", e.PromptSHA256)
		if st := dispatchQueueState(e.Kind); st != "" && newer(ts, e.Seq, a.stateAt, a.stateSeq) {
			a.row.State = st
			a.stateAt, a.stateSeq = ts, e.Seq
			a.hasState = true
		}
		switch e.Kind {
		case dispatch.KindStarted, dispatch.KindAccepted:
			if ts > 0 && (a.startedAt == 0 || ts < a.startedAt) {
				a.startedAt = ts
			}
		case dispatch.KindReceipt, dispatch.KindTurnEnd, dispatch.KindSettled,
			dispatch.KindAbandoned, dispatch.KindUnknown:
			if ts > a.finishedAt {
				a.finishedAt = ts
			}
		}
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	out := make([]dispatchQueueRow, 0, len(accs))
	for _, a := range accs {
		q := a.row
		if strings.TrimSpace(q.LaneID) == "" {
			continue
		}
		if !a.hasState {
			q.State = lanequeue.StateUnknown
		}
		q.EnqueuedAt = firstPositive(a.firstAt, a.lastAt)
		q.UpdatedAt = firstPositive(a.lastAt, q.EnqueuedAt)
		q.DispatchedAt = firstPositive(a.startedAt, q.EnqueuedAt)
		if q.State == lanequeue.StateCompleted || q.State == lanequeue.StateCancelled || q.State == lanequeue.StateUnknown {
			q.FinishedAt = firstPositive(a.finishedAt, q.UpdatedAt)
		}
		q.PromptSHA256 = a.row.PromptSHA256
		out = append(out, q)
	}
	return out, nil
}
