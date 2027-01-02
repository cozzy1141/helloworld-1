package credbroker

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// dash-broker-memory-opt red tests (S1/S2/S3/S4/S5/S7 caps lifecycle).
// then_hash=815092cf8726859039d8b031dbc7406be042818ba8c57cb3a84c92eb4919914c

var redMemOptNow = time.Date(2027, 1, 2, 16, 0, 0, 0, time.UTC)

func redMemOptCap(token string, expires, maxExpires time.Time, status string, revokedAt time.Time) *Capability {
	sum := sha256.Sum256([]byte(token))
	h := hex.EncodeToString(sum[:])
	return &Capability{
		ID: h[:12], TokenSHA256: h, Trace: "trace-" + h[:6], Repo: "acme/demo",
		Grants:       []Grant{{Entry: "git/test", Ops: []string{OpFetch}}},
		IssuedAt:     redMemOptNow.Add(-60 * 24 * time.Hour),
		ExpiresAt:    expires,
		MaxExpiresAt: maxExpires,
		Status:       status,
		RevokedAt:    revokedAt,
		Audience:     "lane",
	}
}

func redMemOptStore(t *testing.T, caps ...*Capability) *Store {
	t.Helper()
	s, err := OpenStore(filepath.Join(t.TempDir(), "capabilities.json"))
	if err != nil {
		t.Fatal(err)
	}
	s.SetClock(func() time.Time { return redMemOptNow })
	for _, c := range caps {
		s.caps[c.TokenSHA256] = c
	}
	return s
}

type redMemOptSink struct {
	ids  []string
	caps []Capability
	err  error
}

func (s *redMemOptSink) WriteCapability(c Capability) error {
	if s.err != nil {
		return s.err
	}
	s.ids = append(s.ids, c.ID)
	s.caps = append(s.caps, c)
	return nil
}

func TestMemOptRedS2CapPruneGraceConstant(t *testing.T) {
	if CapPruneGrace != 7*24*time.Hour {
		t.Fatalf("CapPruneGrace = %s, want 7d (frozen in red)", CapPruneGrace)
	}
}

// S1 happy: expired+grace and revoked+grace are deleted; live cap stays usable;
// sink receives every record before deletion; persisted store and counters match.
func TestMemOptRedS1PruneExpiredRevokedBeyondGrace(t *testing.T) {
	grace := CapPruneGrace
	expired := redMemOptCap("expired",
		redMemOptNow.Add(-grace-time.Hour), redMemOptNow.Add(-grace-time.Second),
		StatusActive, time.Time{})
	revoked := redMemOptCap("revoked",
		redMemOptNow.Add(time.Hour), redMemOptNow.Add(-grace-time.Hour),
		StatusRevoked, redMemOptNow.Add(-grace-time.Second))
	live := redMemOptCap("live",
		redMemOptNow.Add(time.Hour), redMemOptNow.Add(7*time.Hour),
		StatusActive, time.Time{})
	s := redMemOptStore(t, expired, revoked, live)
	sink := &redMemOptSink{}
	s.SetCapabilitySink(sink)

	n, err := s.Prune()
	if err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Fatalf("Prune deleted %d, want 2", n)
	}
	rest := s.List()
	if len(rest) != 1 || rest[0].ID != live.ID {
		t.Fatalf("after prune List=%+v, want only live", rest)
	}
	for _, id := range []string{expired.ID, revoked.ID} {
		found := false
		for _, got := range sink.ids {
			if got == id {
				found = true
			}
		}
		if !found {
			t.Fatalf("pruned cap %s was not notified to sink first: %v", id, sink.ids)
		}
	}
	if _, d := s.AuthorizeOp("live", "git/test", "acme/demo", OpFetch); d != nil {
		t.Fatalf("live cap must stay usable after prune: %+v", d)
	}
	total, prunedTotal := s.CapsStats()
	if total != 1 || prunedTotal != 2 {
		t.Fatalf("CapsStats = (%d,%d), want (1,2)", total, prunedTotal)
	}
	reopened, err := OpenStore(s.path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.List(); len(got) != 1 || got[0].ID != live.ID {
		t.Fatalf("reopened store = %+v, want only live (prune persisted)", got)
	}
	if n2, err := s.Prune(); err != nil || n2 != 0 {
		t.Fatalf("second Prune = (%d,%v), want (0,nil)", n2, err)
	}
}

// S2 boundary: deterministic prune decision at expiry/revocation boundary ±1s;
// zero MaxExpiresAt and sliding-expiry-only records are never deleted; empty
// store is a no-op.
func TestMemOptRedS2PruneBoundaryAndEmptyStore(t *testing.T) {
	grace := CapPruneGrace
	cases := []struct {
		name string
		cap  *Capability
		want int
	}{
		{"max-exactly-grace", redMemOptCap("a", redMemOptNow.Add(-grace), redMemOptNow.Add(-grace), StatusActive, time.Time{}), 0},
		{"max-grace-minus-1s", redMemOptCap("b", redMemOptNow.Add(-grace), redMemOptNow.Add(-grace+time.Second), StatusActive, time.Time{}), 0},
		{"max-grace-plus-1s", redMemOptCap("c", redMemOptNow.Add(-grace), redMemOptNow.Add(-grace-time.Second), StatusActive, time.Time{}), 1},
		{"expires-old-max-future", redMemOptCap("d", redMemOptNow.Add(-48*time.Hour), redMemOptNow.Add(time.Hour), StatusActive, time.Time{}), 0},
		{"zero-max-expires", redMemOptCap("e", redMemOptNow.Add(-365*24*time.Hour), time.Time{}, StatusActive, time.Time{}), 0},
		{"zero-max-revoked-old", redMemOptCap("f", redMemOptNow.Add(-365*24*time.Hour), time.Time{}, StatusRevoked, redMemOptNow.Add(-365*24*time.Hour)), 0},
		{"revoked-exactly-grace", redMemOptCap("g", redMemOptNow.Add(-grace-time.Hour), redMemOptNow.Add(-grace-2*time.Hour), StatusRevoked, redMemOptNow.Add(-grace)), 0},
		{"revoked-grace-minus-1s", redMemOptCap("h", redMemOptNow.Add(-grace-time.Hour), redMemOptNow.Add(-grace-2*time.Hour), StatusRevoked, redMemOptNow.Add(-grace+time.Second)), 0},
		{"revoked-grace-plus-1s", redMemOptCap("i", redMemOptNow.Add(-grace-time.Hour), redMemOptNow.Add(-grace-2*time.Hour), StatusRevoked, redMemOptNow.Add(-grace-time.Second)), 1},
		{"revoked-zero-revokedat", redMemOptCap("j", redMemOptNow.Add(-grace-time.Hour), redMemOptNow.Add(-grace-2*time.Hour), StatusRevoked, time.Time{}), 0},
		{"live", redMemOptCap("k", redMemOptNow.Add(time.Hour), redMemOptNow.Add(7*time.Hour), StatusActive, time.Time{}), 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := redMemOptStore(t, tc.cap)
			n, err := s.Prune()
			if err != nil {
				t.Fatal(err)
			}
			if n != tc.want {
				t.Fatalf("Prune deleted %d, want %d", n, tc.want)
			}
			if got := len(s.List()); got != 1-tc.want {
				t.Fatalf("remaining = %d, want %d", got, 1-tc.want)
			}
		})
	}
	empty := redMemOptStore(t)
	if n, err := empty.Prune(); err != nil || n != 0 {
		t.Fatalf("empty store Prune = (%d,%v), want (0,nil)", n, err)
	}
}

// S3 error / misdelete guard: unexpired caps and recently revoked audit rows
// are preserved; sink failure keeps the candidate and does not increment count.
func TestMemOptRedS3PruneMisdeleteGuardAndSinkFailure(t *testing.T) {
	grace := CapPruneGrace
	expiredOld := redMemOptCap("expired-old",
		redMemOptNow.Add(-grace-2*time.Hour), redMemOptNow.Add(-grace-time.Hour),
		StatusActive, time.Time{})
	live := redMemOptCap("live",
		redMemOptNow.Add(time.Hour), redMemOptNow.Add(7*time.Hour),
		StatusActive, time.Time{})
	revokedRecent := redMemOptCap("revoked-recent",
		redMemOptNow.Add(-grace-time.Hour), redMemOptNow.Add(-grace-2*time.Hour),
		StatusRevoked, redMemOptNow.Add(-time.Hour))
	s := redMemOptStore(t, expiredOld, live, revokedRecent)
	sink := &redMemOptSink{}
	s.SetCapabilitySink(sink)

	n, err := s.Prune()
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("Prune deleted %d, want 1 (only expired-old)", n)
	}
	rest := s.List()
	if len(rest) != 2 {
		t.Fatalf("remaining = %d, want live + recently revoked audit row", len(rest))
	}
	ids := map[string]bool{}
	for _, c := range rest {
		ids[c.ID] = true
	}
	if !ids[live.ID] || !ids[revokedRecent.ID] || ids[expiredOld.ID] {
		t.Fatalf("misdelete guard failed: rest=%+v", rest)
	}

	// Sink failure keeps the candidate and surfaces the error.
	failCap := redMemOptCap("fail",
		redMemOptNow.Add(-grace-2*time.Hour), redMemOptNow.Add(-grace-time.Hour),
		StatusActive, time.Time{})
	s2 := redMemOptStore(t, failCap)
	s2.SetCapabilitySink(&redMemOptSink{err: errors.New("sink down")})
	if n, err := s2.Prune(); err == nil || n != 0 || len(s2.List()) != 1 {
		t.Fatalf("sink failure Prune = (%d,%v) rest=%d, want (0,err,1)", n, err, len(s2.List()))
	}
	if _, pruned := s2.CapsStats(); pruned != 0 {
		t.Fatalf("prunedTotal = %d after failed prune, want 0", pruned)
	}
}

// S7 lifecycle, four questions with probe evidence:
//  1. who registers: broker Issue path mints a usable cap;
//  2. who removes: expiry/revocation + Prune (and OpenStore filtering below);
//  3. post-removal presentation: old token is denied, audit sink has the
//     terminal row, and CapsStats has no fake-live residue;
//  4. recovery: re-issuing a new cap restores authorization.
func TestMemOptRedS7CapsLifecycleFourQuestions(t *testing.T) {
	s, err := OpenStore(filepath.Join(t.TempDir(), "capabilities.json"))
	if err != nil {
		t.Fatal(err)
	}
	s.SetClock(func() time.Time { return redMemOptNow })
	sink := &redMemOptSink{}
	s.SetCapabilitySink(sink)

	// Q1 register via broker cap issuance path.
	tok1, cap1, err := s.Issue(IssueInput{
		Trace: "t1", Repo: "acme/demo",
		Grants: []Grant{{Entry: "git/test", Ops: []string{OpFetch}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, d := s.AuthorizeOp(tok1, "git/test", "acme/demo", OpFetch); d != nil {
		t.Fatalf("Q1 newly issued cap must authorize: %+v", d)
	}

	// Q2 remove: advance past MaxExpiresAt+grace, prune.
	s.SetClock(func() time.Time {
		return cap1.MaxExpiresAt.Add(CapPruneGrace + time.Hour)
	})
	n, err := s.Prune()
	if err != nil || n != 1 {
		t.Fatalf("Q2 Prune = (%d,%v), want (1,nil)", n, err)
	}

	// Q3 post-removal presentation: old token denied (unknown class after
	// prune), audit sink got the cap row, no fake live count remains.
	if _, d := s.AuthorizeOp(tok1, "git/test", "acme/demo", OpFetch); d == nil {
		t.Fatal("Q3 pruned token must not stay usable")
	} else if d.Code != CodeTokenMissing && d.Code != CodeTokenInvalid {
		t.Fatalf("Q3 pruned token denial = %q, want unknown/invalid class", d.Code)
	}
	if _, d := s.AuthorizeAPI(tok1, "github", "api.github.com", "/x", "GET", ""); d == nil ||
		(d.Code != CodeTokenMissing && d.Code != CodeTokenInvalid) {
		t.Fatalf("Q3 pruned token API denial = %+v, want unknown/invalid class", d)
	}
	foundAudit := false
	for _, c := range sink.caps {
		if c.ID == cap1.ID {
			foundAudit = true
		}
	}
	if !foundAudit {
		t.Fatalf("Q3 audit sink must retain terminal row for %s, saw %+v", cap1.ID, sink.ids)
	}
	total, prunedTotal := s.CapsStats()
	if total != 0 || prunedTotal != 1 {
		t.Fatalf("Q3 CapsStats = (%d,%d), want (0,1) no fake alive residue", total, prunedTotal)
	}

	// Q4 recovery: re-issue restores usable capability.
	tok2, _, err := s.Issue(IssueInput{
		Trace: "t2", Repo: "acme/demo",
		Grants: []Grant{{Entry: "git/test", Ops: []string{OpFetch}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, d := s.AuthorizeOp(tok2, "git/test", "acme/demo", OpFetch); d != nil {
		t.Fatalf("Q4 reissued cap must work: %+v", d)
	}

	// Revoked lifecycle on a fresh store: revoke -> grace elapsed -> prune ->
	// denied + audit row kept.
	sRev, err := OpenStore(filepath.Join(t.TempDir(), "revoked-caps.json"))
	if err != nil {
		t.Fatal(err)
	}
	sRev.SetClock(func() time.Time { return redMemOptNow })
	sinkRev := &redMemOptSink{}
	sRev.SetCapabilitySink(sinkRev)
	tok3, cap3, err := sRev.Issue(IssueInput{
		Trace: "t3", Repo: "acme/demo",
		Grants: []Grant{{Entry: "git/test", Ops: []string{OpFetch}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	revokeNow := redMemOptNow
	if _, err := sRev.Revoke(tok3, "test-revoke"); err != nil {
		t.Fatal(err)
	}
	sRev.SetClock(func() time.Time {
		pruneAt := cap3.MaxExpiresAt.Add(CapPruneGrace + time.Second)
		if revokedPrune := revokeNow.Add(CapPruneGrace + time.Second); revokedPrune.After(pruneAt) {
			pruneAt = revokedPrune
		}
		return pruneAt
	})
	if n, err := sRev.Prune(); err != nil || n != 1 {
		t.Fatalf("revoked lifecycle Prune = (%d,%v), want (1,nil)", n, err)
	}
	if _, d := sRev.AuthorizeOp(tok3, "git/test", "acme/demo", OpFetch); d == nil {
		t.Fatal("revoked+pruned token must be denied")
	}
	foundRevokedAudit := false
	for _, c := range sinkRev.caps {
		if c.ID == cap3.ID {
			foundRevokedAudit = true
		}
	}
	if !foundRevokedAudit {
		t.Fatalf("revoked lifecycle audit row missing for %s", cap3.ID)
	}
}

// S2/S4 OpenStore filtering: records already beyond grace (expired/revoked)
// must not be loaded as live caps, while unexpired and within-grace records
// are preserved (no over-filtering).
func TestMemOptRedS2S4OpenStoreFiltersDeadCapsWithoutOverFiltering(t *testing.T) {
	now := time.Now().UTC()
	oldExpired := redMemOptCap("open-old-expired",
		now.Add(-30*24*time.Hour), now.Add(-30*24*time.Hour), StatusActive, time.Time{})
	oldRevoked := redMemOptCap("open-old-revoked",
		now.Add(-30*24*time.Hour), now.Add(-30*24*time.Hour),
		StatusRevoked, now.Add(-30*24*time.Hour))
	recentExpired := redMemOptCap("open-recent-expired",
		now.Add(-time.Hour), now.Add(-time.Hour), StatusActive, time.Time{})
	recentRevoked := redMemOptCap("open-recent-revoked",
		now.Add(-time.Hour), now.Add(-time.Hour), StatusRevoked, now.Add(-time.Hour))
	live := redMemOptCap("open-live",
		now.Add(time.Hour), now.Add(24*time.Hour), StatusActive, time.Time{})
	path := filepath.Join(t.TempDir(), "capabilities.json")
	raw, err := json.Marshal(map[string]any{
		"version":      1,
		"capabilities": []*Capability{oldExpired, oldRevoked, recentExpired, recentRevoked, live},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]bool{}
	for _, c := range s.List() {
		ids[c.ID] = true
	}
	if ids[oldExpired.ID] || ids[oldRevoked.ID] {
		t.Fatalf("OpenStore loaded caps beyond grace as live: %v", ids)
	}
	for _, c := range []*Capability{recentExpired, recentRevoked, live} {
		if !ids[c.ID] {
			t.Fatalf("OpenStore over-filtered in-grace/live cap %s: %v", c.ID, ids)
		}
	}
	if _, d := s.AuthorizeOp("open-old-expired", "git/test", "acme/demo", OpFetch); d == nil {
		t.Fatal("filtered expired cap must not authorize")
	}
	if _, d := s.AuthorizeOp("open-live", "git/test", "acme/demo", OpFetch); d != nil {
		t.Fatalf("live cap must authorize after OpenStore: %+v", d)
	}
}

// property: random cap sets prune to a subset, never delete protected records,
// count matches actual deletions, second prune is idempotent 0.
func TestMemOptRedS2PrunePropertyInvariants(t *testing.T) {
	rng := rand.New(rand.NewSource(20270102))
	for iter := 0; iter < 200; iter++ {
		n := rng.Intn(24)
		var caps []*Capability
		protected := map[string]bool{}
		for i := 0; i < n; i++ {
			age := time.Duration(rng.Intn(40*24)) * time.Hour
			maxExp := redMemOptNow.Add(-age)
			if rng.Intn(8) == 0 {
				maxExp = time.Time{}
			}
			status := StatusActive
			var revokedAt time.Time
			if rng.Intn(3) == 0 {
				status = StatusRevoked
				revokedAt = redMemOptNow.Add(-time.Duration(rng.Intn(40*24)) * time.Hour)
			}
			c := redMemOptCap(string(rune('a'+i%26))+string(rune('0'+iter%10))+string(rune('A'+i)),
				redMemOptNow.Add(-age), maxExp, status, revokedAt)
			c.TokenSHA256 = c.TokenSHA256[:56] + hex.EncodeToString([]byte{byte(iter), byte(i), 0, 0})
			c.ID = c.TokenSHA256[:12]
			caps = append(caps, c)
			if maxExp.IsZero() || !redMemOptNow.After(maxExp.Add(CapPruneGrace)) ||
				(status == StatusRevoked && (revokedAt.IsZero() || !redMemOptNow.After(revokedAt.Add(CapPruneGrace)))) {
				protected[c.ID] = true
			}
		}
		s := redMemOptStore(t, caps...)
		deleted, err := s.Prune()
		if err != nil {
			t.Fatalf("iter %d: %v", iter, err)
		}
		rest := s.List()
		if deleted != n-len(rest) {
			t.Fatalf("iter %d: deleted=%d n=%d rest=%d", iter, deleted, n, len(rest))
		}
		for _, c := range rest {
			delete(protected, c.ID)
		}
		if len(protected) != 0 {
			t.Fatalf("iter %d: protected caps pruned: %v", iter, protected)
		}
		if again, err := s.Prune(); err != nil || again != 0 {
			t.Fatalf("iter %d: second Prune=(%d,%v), want idempotent 0", iter, again, err)
		}
		if total, prunedTotal := s.CapsStats(); total != len(rest) || prunedTotal != int64(deleted) {
			t.Fatalf("iter %d: CapsStats=(%d,%d) rest=%d deleted=%d",
				iter, total, prunedTotal, len(rest), deleted)
		}
	}
}
