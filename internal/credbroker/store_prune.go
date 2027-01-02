package credbroker

import (
	"fmt"
	"time"
)

// CapPruneGrace is how long an expired/revoked capability record is kept
// after its hard deadline before Prune may delete it. The grace window
// covers denial-code precision (agents distinguish token-expired/revoked
// from forged), Revoke idempotency, and audit reconciliation against the
// cred_capabilities projection. Frozen at 7d in the red stage of
// dash-broker-memory-opt; after it, denial precision loss is explicit
// (unknown token) and Revoke returns ErrNotFound.
const CapPruneGrace = 7 * 24 * time.Hour

// prunable reports whether a record may be deleted at now. Fail-safe
// rules: a zero MaxExpiresAt (POC-era record) is never pruned; expiry is
// judged on MaxExpiresAt (the hard cap Renew cannot pass), not the
// sliding ExpiresAt; a revoked record must also be past RevokedAt+grace
// with a non-zero RevokedAt.
func prunable(c *Capability, now time.Time) bool {
	if c == nil || c.MaxExpiresAt.IsZero() {
		return false
	}
	if !now.After(c.MaxExpiresAt.Add(CapPruneGrace)) {
		return false
	}
	if c.Status == StatusRevoked {
		if c.RevokedAt.IsZero() || !now.After(c.RevokedAt.Add(CapPruneGrace)) {
			return false
		}
	}
	return true
}

// Prune deletes expired/revoked records past CapPruneGrace and persists
// the shrunken store. Audit zero-gap contract: every record is notified
// to the capability sink (cred_capabilities projection) before deletion,
// and a sink write failure keeps that record and surfaces an error
// instead of silently losing the audit row. Callers must run
// SyncCapabilities before the first Prune after OpenStore so records
// that were never synced still reach the projection (cmd/cred-broker
// syncThenPruneCaps). The projection itself is never deleted here: it
// keeps the terminal-state row for audit queries.
func (s *Store) Prune() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.clock().UTC()
	var doomed []*Capability
	for _, c := range s.caps {
		if prunable(c, now) {
			doomed = append(doomed, c)
		}
	}
	if len(doomed) == 0 {
		return 0, nil
	}
	deleted := make([]*Capability, 0, len(doomed))
	var firstErr error
	for _, c := range doomed {
		if err := s.deletePrunedLocked(c); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		deleted = append(deleted, c)
	}
	if len(deleted) == 0 {
		return 0, firstErr
	}
	if err := s.saveLocked(); err != nil {
		// Roll back in-memory deletions so memory and file stay in sync.
		for _, c := range deleted {
			s.caps[c.TokenSHA256] = c
		}
		return 0, err
	}
	s.prunedTotal += int64(len(deleted))
	return len(deleted), firstErr
}

// CapsStats returns the live record count and the cumulative number of
// records Prune has deleted in this process (broker /metrics surface).
func (s *Store) CapsStats() (total int, prunedTotal int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.caps), s.prunedTotal
}

// deletePrunedLocked notifies the sink before deleting one record; a sink
// failure keeps the record (audit zero-gap) and returns the error.
func (s *Store) deletePrunedLocked(c *Capability) error {
	if s.capSink != nil {
		if err := s.capSink.WriteCapability(*c.Clone()); err != nil {
			return fmt.Errorf("cred-broker: prune sink write %s: %w", c.ID, err)
		}
	}
	delete(s.caps, c.TokenSHA256)
	return nil
}
