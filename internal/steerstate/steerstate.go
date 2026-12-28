// Package steerstate is the minimal steer/queue + state-projection state
// machine for super-3-steer-state (spec §3/§4/§6 R6-R12, then_hash ec9091ce).
// Steer = interrupt with mandatory ack + invalidates declaration; queue =
// consume after current step. Push surface is a closed set
// (decision/authorization/stuck); zero events means zero pushes.
package steerstate

import (
	"errors"
	"sort"
	"time"
)

// pushKinds is the closed push set (§4.1); all else is state-surface only.
var pushKinds = map[string]bool{
	KindDecision: true, KindAuthorization: true, KindStuck: true,
}

const (
	KindDecision      = "decision"
	KindAuthorization = "authorization"
	KindStuck         = "stuck"
)

var (
	ErrThenChange        = errors.New("steer cannot change then_hash")
	ErrDiscardUndeclared = errors.New("ack must declare discarded invalidates")
	ErrExternalTrust     = errors.New("trust=external cannot create/dispatch/credential")
	ErrUnknownSession    = errors.New("unknown session")
)

type SteerMsg struct {
	Text        string
	Invalidates []string
	NewThenHash string // non-empty and != current => rejected (R8)
}

type Event struct {
	Kind      string
	Priority  string // "p0" or ""
	SessionID string
	Detail    string
}

type Receipt struct {
	TurnID    string
	Text      string
	Discarded []string
}

type Candidate struct {
	IdempotencyKey string
	Action         string
	Approved       bool
}

type Session struct {
	ID               string
	ThenHash         string
	CurrentTurn      string
	StepDone         bool
	PendingSteer     bool
	PendingSteerText string
	SteerCoalesced   int
	Turned           bool
	SuspectFrozen    bool

	steerAt     time.Time
	invalidates []string
	outputs     []string
	discarded   map[string]bool
	queue       []string
}

type Machine struct {
	ackTimeout time.Duration
	now        func() time.Time
	sessions   map[string]*Session
	pushes     []Event
	candidates map[string]*Candidate
	tasks      []string
}

func NewMachine(ackTimeout time.Duration, now func() time.Time) *Machine {
	if now == nil {
		now = time.Now
	}
	return &Machine{ackTimeout: ackTimeout, now: now,
		sessions: map[string]*Session{}, candidates: map[string]*Candidate{}}
}

func (m *Machine) RegisterSession(id, thenHash, turn string) {
	m.sessions[id] = &Session{ID: id, ThenHash: thenHash, CurrentTurn: turn,
		discarded: map[string]bool{}}
}

func (m *Machine) Session(id string) (*Session, bool) {
	s, ok := m.sessions[id]
	return s, ok
}

func (m *Machine) RegisterOutput(id, out string) {
	if s, ok := m.sessions[id]; ok {
		s.outputs = append(s.outputs, out)
	}
}

// Steer delivers an interrupting correction. Unacked steer coalesces:
// latest wins, count increments (§3.2 frequency control).
func (m *Machine) Steer(id string, msg SteerMsg) error {
	s, ok := m.sessions[id]
	if !ok {
		return ErrUnknownSession
	}
	if msg.NewThenHash != "" && msg.NewThenHash != s.ThenHash {
		return ErrThenChange
	}
	if s.PendingSteer {
		s.SteerCoalesced++
	}
	s.PendingSteer = true
	s.PendingSteerText = msg.Text
	s.invalidates = append([]string(nil), msg.Invalidates...)
	s.steerAt = m.now()
	s.Turned = false
	return nil
}

// AckSteer records steer.acked; discarded must cover invalidates (R7).
func (m *Machine) AckSteer(id, turnID, stoppedStep string, discarded []string) (Receipt, error) {
	s, ok := m.sessions[id]
	if !ok {
		return Receipt{}, ErrUnknownSession
	}
	declared := map[string]bool{}
	for _, d := range discarded {
		declared[d] = true
	}
	for _, inv := range s.invalidates {
		if !declared[inv] {
			return Receipt{}, ErrDiscardUndeclared
		}
	}
	for _, d := range discarded {
		s.discarded[d] = true
	}
	s.PendingSteer = false
	s.Turned = true
	s.SuspectFrozen = false
	s.CurrentTurn = turnID
	return Receipt{TurnID: turnID, Discarded: append([]string(nil), discarded...)}, nil
}

// CheckTimeouts marks ack-overdue sessions suspect-frozen and emits p0
// stuck events; it never assumes the session turned (R6).
func (m *Machine) CheckTimeouts() []Event {
	var evs []Event
	ids := make([]string, 0, len(m.sessions))
	for id := range m.sessions {
		ids = append(ids, id)
	}
	sort.Strings(ids) // deterministic event order
	for _, id := range ids {
		s := m.sessions[id]
		if s.PendingSteer && !s.SuspectFrozen && m.now().Sub(s.steerAt) > m.ackTimeout {
			s.SuspectFrozen = true
			ev := Event{Kind: KindStuck, Priority: "p0", SessionID: s.ID,
				Detail: "steer ack timeout: suspect frozen"}
			evs = append(evs, ev)
			m.Emit(ev)
		}
	}
	return evs
}

func (m *Machine) Deliverable(id string) []string {
	s, ok := m.sessions[id]
	if !ok {
		return nil
	}
	var out []string
	for _, o := range s.outputs {
		if !s.discarded[o] {
			out = append(out, o)
		}
	}
	return out
}

// Queue appends a non-interrupting correction (R9).
func (m *Machine) Queue(id, text string) {
	if s, ok := m.sessions[id]; ok {
		s.queue = append(s.queue, text)
	}
}

func (m *Machine) CompleteStep(id string) {
	if s, ok := m.sessions[id]; ok {
		s.StepDone = true
	}
}

// ConsumeQueue only succeeds after the current step completed; the
// consumed receipt carries the new turn_id.
func (m *Machine) ConsumeQueue(id, turnID string) (Receipt, bool) {
	s, ok := m.sessions[id]
	if !ok || !s.StepDone || len(s.queue) == 0 {
		return Receipt{}, false
	}
	text := s.queue[0]
	s.queue = s.queue[1:]
	s.StepDone = false
	s.CurrentTurn = turnID
	return Receipt{TurnID: turnID, Text: text}, true
}

// Emit pushes only the closed set decision/authorization/stuck (§4);
// anything else is state-surface only. No events => no pushes (R10).
func (m *Machine) Emit(ev Event) {
	if pushKinds[ev.Kind] {
		m.pushes = append(m.pushes, ev)
	}
}

func (m *Machine) Pushes() []Event { return append([]Event(nil), m.pushes...) }

// CheckProjection: projection vs log-recompute diff is itself p0 (R10).
func (m *Machine) CheckProjection(logHash, projHash string) *Event {
	if logHash == projHash {
		return nil
	}
	ev := Event{Kind: KindStuck, Priority: "p0", Detail: "projection diff"}
	m.Emit(ev)
	return &ev
}

// OnBuildFinished: red build yields a candidate only, never a task (R11).
func (m *Machine) OnBuildFinished(green bool, buildID string) *Candidate {
	if green {
		return nil
	}
	key := "build-red:" + buildID
	if c, ok := m.candidates[key]; ok {
		return c
	}
	c := &Candidate{IdempotencyKey: key, Action: "open_fix_task"}
	m.candidates[key] = c
	return c
}

// ApproveCandidate creates the task exactly once per idempotency key.
func (m *Machine) ApproveCandidate(key string) bool {
	c, ok := m.candidates[key]
	if !ok || c.Approved {
		return false
	}
	c.Approved = true
	m.tasks = append(m.tasks, key)
	return true
}

func (m *Machine) Tasks() []string { return append([]string(nil), m.tasks...) }

// AttemptAction enforces the external-trust injection line (R12).
func (m *Machine) AttemptAction(trust, action string) error {
	if trust == "external" {
		switch action {
		case "create_task", "dispatch", "credential":
			return ErrExternalTrust
		}
	}
	return nil
}
