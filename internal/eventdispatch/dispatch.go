// Package eventdispatch is the production Go port of the super-2
// two-level event filter (topic prefix -> predicate), batching and
// direct subscription passthrough. The root-level Python prototype
// (event_dispatch.py) had no production caller and was not shipped in
// the bridge image; this package is wired from cmd/bridge flag-audit.
package eventdispatch

import (
	"reflect"
	"strings"
)

// Event is one dispatchable event.
type Event struct {
	ID    int
	Topic string
	Prio  string
}

type subscription struct {
	prefix string
	pred   func(Event) bool
	handler func([]Event)
	direct bool
}

type pendingEvent struct {
	handler func([]Event)
	event   Event
}

// Dispatcher routes events to subscribers: level-1 topic-prefix match,
// level-2 predicate, direct handlers fire immediately, others batch
// until batchSize pending or Flush.
type Dispatcher struct {
	batchSize int
	subs      []subscription
	pending   []pendingEvent
}

// New returns a Dispatcher flushing batches at batchSize pending events.
func New(batchSize int) *Dispatcher {
	return &Dispatcher{batchSize: batchSize}
}

// Subscribe registers handler for topicPrefix; pred may be nil.
func (d *Dispatcher) Subscribe(topicPrefix string, pred func(Event) bool, handler func([]Event), direct bool) {
	d.subs = append(d.subs, subscription{topicPrefix, pred, handler, direct})
}

// Publish routes one event and returns delivered event IDs.
func (d *Dispatcher) Publish(event Event) []int {
	var delivered []int
	for _, s := range d.subs {
		if !strings.HasPrefix(event.Topic, s.prefix) {
			continue // level 1
		}
		if s.pred != nil && !s.pred(event) {
			continue // level 2
		}
		if s.direct {
			s.handler([]Event{event})
			delivered = append(delivered, event.ID)
		} else {
			d.pending = append(d.pending, pendingEvent{s.handler, event})
		}
	}
	if len(d.pending) >= d.batchSize {
		delivered = append(delivered, d.Flush()...)
	}
	return delivered
}

// Flush delivers all pending batched events grouped by handler, in
// first-seen handler order, and returns delivered event IDs.
func (d *Dispatcher) Flush() []int {
	type group struct {
		handler func([]Event)
		events  []Event
	}
	var groups []*group
	byHandler := map[uintptr]*group{}
	for _, p := range d.pending {
		key := handlerKey(p.handler)
		g, ok := byHandler[key]
		if !ok {
			g = &group{handler: p.handler}
			byHandler[key] = g
			groups = append(groups, g)
		}
		g.events = append(g.events, p.event)
	}
	d.pending = nil
	var out []int
	for _, g := range groups {
		g.handler(g.events)
		for _, e := range g.events {
			out = append(out, e.ID)
		}
	}
	return out
}

func handlerKey(h func([]Event)) uintptr {
	return reflect.ValueOf(h).Pointer()
}
