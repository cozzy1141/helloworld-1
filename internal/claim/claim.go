// Package claim is the C2 scarce-resource lease: CAS acquire with a
// monotonic fencing token so stale writers are rejected, never queued
// behind a whole-team lock.
package claim

import (
	"errors"
	"fmt"
	"sync"
	"time"
)

type Lease struct {
	Resource string
	Owner    string
	Fence    int64
	Expires  time.Time
}

type ErrHeld struct{ Holder string }

func (e *ErrHeld) Error() string { return "held by " + e.Holder }

type Store struct {
	mu     sync.Mutex
	leases map[string]Lease
	fence  map[string]int64
}

func NewStore() *Store {
	return &Store{leases: map[string]Lease{}, fence: map[string]int64{}}
}

func (s *Store) Acquire(resource, owner string, ttl time.Duration, now time.Time) (Lease, error) {
	if resource == "" || owner == "" || ttl <= 0 {
		return Lease{}, errors.New("claim: resource, owner and positive ttl required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, ok := s.leases[resource]
	if ok && now.Before(cur.Expires) {
		if cur.Owner != owner {
			return Lease{}, &ErrHeld{Holder: cur.Owner}
		}
		cur.Expires = now.Add(ttl) // renew: fence unchanged
		s.leases[resource] = cur
		return cur, nil
	}
	s.fence[resource]++
	l := Lease{Resource: resource, Owner: owner, Fence: s.fence[resource], Expires: now.Add(ttl)}
	s.leases[resource] = l
	return l, nil
}

func (s *Store) Release(resource, owner string, fence int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, ok := s.leases[resource]
	if !ok {
		return fmt.Errorf("claim: %s not held", resource)
	}
	if cur.Owner != owner || cur.Fence != fence {
		return fmt.Errorf("claim: %s held by %s fence %d", resource, cur.Owner, cur.Fence)
	}
	delete(s.leases, resource)
	return nil
}

// Check reports whether owner+fence is the current unexpired holder.
func (s *Store) Check(resource, owner string, fence int64, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, ok := s.leases[resource]
	return ok && cur.Owner == owner && cur.Fence == fence && now.Before(cur.Expires)
}
