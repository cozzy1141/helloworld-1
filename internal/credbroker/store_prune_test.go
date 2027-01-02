package credbroker

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"math/rand"
	"path/filepath"
	"testing"
	"time"
)

// dash-broker-memory-opt ② S1/S2/S3/S5/S7 (then_hash
// 8b6b8d325bf496b181d609be4c43416b2ca9ca84964fca640813dbc60e9cc865).
// 裁决（零审计缺口方案）：Prune 只删已过宽限期（CapPruneGrace=7d）的
// 过期/吊销记录，删前逐条 notify sink 保证 cred_capabilities 投影有
// 终态行，sink 写失败不删。宽限期后 denial 精度明示丢失：token 变
// unknown（token-invalid/token-missing），Revoke 变 ErrNotFound——
// 本文件把该行为变化钉死，不假装幂等保留。

var pruneNow = time.Date(2027, 1, 2, 16, 0, 0, 0, time.UTC)

func pruneCap(token string, expires, maxExpires time.Time, status string, revokedAt time.Time) *Capability {
	sum := sha256.Sum256([]byte(token))
	h := hex.EncodeToString(sum[:])
	return &Capability{
		ID: h[:12], TokenSHA256: h, Trace: "trace-" + h[:6], Repo: "acme/demo",
		Grants:       []Grant{{Entry: "git/test", Ops: []string{OpFetch}}},
		IssuedAt:     pruneNow.Add(-60 * 24 * time.Hour),
		ExpiresAt:    expires,
		MaxExpiresAt: maxExpires,
		Status:       status,
		RevokedAt:    revokedAt,
		Audience:     "lane",
	}
}

func pruneStore(t *testing.T, caps ...*Capability) *Store {
	t.Helper()
	s, err := OpenStore(filepath.Join(t.TempDir(), "capabilities.json"))
	if err != nil {
		t.Fatal(err)
	}
	s.SetClock(func() time.Time { return pruneNow })
	for _, c := range caps {
		s.caps[c.TokenSHA256] = c
	}
	return s
}

type pruneSink struct {
	ids []string
	err error
}

func (s *pruneSink) WriteCapability(c Capability) error {
	if s.err != nil {
		return s.err
	}
	s.ids = append(s.ids, c.ID)
	return nil
}

func TestPruneGraceConstant(t *testing.T) {
	if CapPruneGrace != 7*24*time.Hour {
		t.Fatalf("CapPruneGrace = %s, want 7d (frozen at red stage)", CapPruneGrace)
	}
}

// S1 happy：过期+grace、吊销+grace 被删；有效 cap 保留且仍可鉴权；
// 删前逐条 notify；文件回写后重开条数一致；计数与实际删除一致。
func TestPruneExpiredAndRevokedBeyondGrace(t *testing.T) {
	grace := CapPruneGrace
	expired := pruneCap("expired", pruneNow.Add(-grace-time.Hour), pruneNow.Add(-grace-time.Second), StatusActive, time.Time{})
	revoked := pruneCap("revoked", pruneNow.Add(time.Hour), pruneNow.Add(-grace-time.Hour),
		StatusRevoked, pruneNow.Add(-grace-time.Second))
	live := pruneCap("live", pruneNow.Add(time.Hour), pruneNow.Add(7*time.Hour), StatusActive, time.Time{})
	s := pruneStore(t, expired, revoked, live)
	sink := &pruneSink{}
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
	notified := map[string]bool{}
	for _, id := range sink.ids {
		notified[id] = true
	}
	if !notified[expired.ID] || !notified[revoked.ID] {
		t.Fatalf("every pruned cap must be notified to sink first, saw %v", sink.ids)
	}
	if _, d := s.AuthorizeOp("live", "git/test", "acme/demo", OpFetch); d != nil {
		t.Fatalf("live cap must stay usable after prune: %+v", d)
	}
	total, prunedTotal := s.CapsStats()
	if total != 1 || prunedTotal != 2 {
		t.Fatalf("CapsStats = (%d,%d), want (1,2)", total, prunedTotal)
	}
	// 回写落盘：重开同一文件只剩 live。
	reopened, err := OpenStore(s.path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.List(); len(got) != 1 || got[0].ID != live.ID {
		t.Fatalf("reopened store = %+v, want only live (prune persisted)", got)
	}
	// 幂等：第二次 Prune 删 0。
	if n2, err := s.Prune(); err != nil || n2 != 0 {
		t.Fatalf("second Prune = (%d,%v), want (0,nil)", n2, err)
	}
}

// S2 boundary：恰 grace 不删、grace+1s 删；MaxExpiresAt 零值不删；
// ExpiresAt 已过但 MaxExpiresAt 未到（可续窗口）不删；刚吊销不删；
// 空 store no-op。
func TestPruneBoundaries(t *testing.T) {
	grace := CapPruneGrace
	cases := []struct {
		name string
		cap  *Capability
		want int
	}{
		{"exactly-grace", pruneCap("a", pruneNow.Add(-grace), pruneNow.Add(-grace), StatusActive, time.Time{}), 0},
		{"grace-plus-1s", pruneCap("b", pruneNow.Add(-grace), pruneNow.Add(-grace-time.Second), StatusActive, time.Time{}), 1},
		{"grace-minus-1s", pruneCap("c", pruneNow.Add(-grace), pruneNow.Add(-grace+time.Second), StatusActive, time.Time{}), 0},
		{"zero-max-expires", pruneCap("d", pruneNow.Add(-365*24*time.Hour), time.Time{}, StatusActive, time.Time{}), 0},
		{"zero-max-revoked-old", pruneCap("e", pruneNow.Add(-365*24*time.Hour), time.Time{}, StatusRevoked, pruneNow.Add(-365*24*time.Hour)), 0},
		{"expires-past-max-future", pruneCap("f", pruneNow.Add(-time.Hour), pruneNow.Add(time.Hour), StatusActive, time.Time{}), 0},
		{"revoked-recently", pruneCap("g", pruneNow.Add(time.Hour), pruneNow.Add(-grace-time.Hour), StatusRevoked, pruneNow.Add(-time.Hour)), 0},
		{"revoked-exactly-grace", pruneCap("h", pruneNow.Add(time.Hour), pruneNow.Add(-grace-time.Hour), StatusRevoked, pruneNow.Add(-grace)), 0},
		{"revoked-grace-plus-1s", pruneCap("i", pruneNow.Add(time.Hour), pruneNow.Add(-grace-time.Hour), StatusRevoked, pruneNow.Add(-grace-time.Second)), 1},
		{"revoked-zero-revokedat", pruneCap("j", pruneNow.Add(time.Hour), pruneNow.Add(-grace-time.Hour), StatusRevoked, time.Time{}), 0},
		{"live", pruneCap("k", pruneNow.Add(time.Hour), pruneNow.Add(7*time.Hour), StatusActive, time.Time{}), 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := pruneStore(t, tc.cap)
			n, err := s.Prune()
			if err != nil {
				t.Fatal(err)
			}
			if n != tc.want {
				t.Fatalf("Prune deleted %d, want %d", n, tc.want)
			}
			if got := len(s.List()); got != 1-tc.want {
				t.Fatalf("rest = %d, want %d", got, 1-tc.want)
			}
		})
	}
	empty := pruneStore(t)
	if n, err := empty.Prune(); err != nil || n != 0 {
		t.Fatalf("empty store Prune = (%d,%v), want (0,nil)", n, err)
	}
}

// S3 error：sink 写失败不删该条（审计零缺口），错误上抛，计数不涨。
func TestPruneSinkFailureKeepsRecord(t *testing.T) {
	old := pruneCap("old", pruneNow.Add(-30*24*time.Hour), pruneNow.Add(-29*24*time.Hour), StatusActive, time.Time{})
	s := pruneStore(t, old)
	s.SetCapabilitySink(&pruneSink{err: errors.New("db down")})
	n, err := s.Prune()
	if err == nil {
		t.Fatal("sink failure must return error")
	}
	if n != 0 || len(s.List()) != 1 {
		t.Fatalf("sink failure: pruned=%d rest=%d, want 0/1", n, len(s.List()))
	}
	if _, prunedTotal := s.CapsStats(); prunedTotal != 0 {
		t.Fatalf("prunedTotal = %d after failed prune, want 0", prunedTotal)
	}
}

// S5 regression 明示精度丢失：prune 前 denial 是 token-expired/revoked，
// prune 后变 unknown 类；Revoke 已 prune token 变 ErrNotFound。
// 宽限期内（未 prune）旧行为不变。
func TestPruneDenialPrecisionLossExplicit(t *testing.T) {
	grace := CapPruneGrace
	expired := pruneCap("expired", pruneNow.Add(-grace-time.Hour), pruneNow.Add(-grace-time.Hour), StatusActive, time.Time{})
	revoked := pruneCap("revoked", pruneNow.Add(time.Hour), pruneNow.Add(-grace-time.Hour),
		StatusRevoked, pruneNow.Add(-grace-time.Hour))
	s := pruneStore(t, expired, revoked)

	if _, d := s.AuthorizeAPI("expired", "github", "api.github.com", "/x", "GET", ""); d == nil || d.Code != CodeTokenExpired {
		t.Fatalf("pre-prune expired denial = %+v, want token-expired", d)
	}
	if _, d := s.AuthorizeAPI("revoked", "github", "api.github.com", "/x", "GET", ""); d == nil || d.Code != CodeTokenRevoked {
		t.Fatalf("pre-prune revoked denial = %+v, want token-revoked", d)
	}
	if _, err := s.Prune(); err != nil {
		t.Fatal(err)
	}
	if _, d := s.AuthorizeAPI("expired", "github", "api.github.com", "/x", "GET", ""); d == nil || d.Code != CodeTokenInvalid {
		t.Fatalf("post-prune expired denial = %+v, want token-invalid (explicit precision loss after grace)", d)
	}
	if _, d := s.AuthorizeAPI("revoked", "github", "api.github.com", "/x", "GET", ""); d == nil || d.Code != CodeTokenInvalid {
		t.Fatalf("post-prune revoked denial = %+v, want token-invalid (explicit precision loss after grace)", d)
	}
	if _, err := s.Revoke("revoked", "again"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Revoke pruned token err = %v, want ErrNotFound (idempotency ends at prune)", err)
	}
}

// S7 lifecycle：注册(Issue) -> 过期 -> prune -> 旧 token 不复活 ->
// 重新签发恢复可用。
func TestPruneLifecycleReissue(t *testing.T) {
	s := pruneStore(t)
	tok, cap1, err := s.Issue(IssueInput{
		Trace: "t1", Repo: "acme/demo",
		Grants: []Grant{{Entry: "git/test", Ops: []string{OpFetch}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	// 把签发记录拨到宽限期外（模拟到期+grace 流逝）。
	s.mu.Lock()
	rec := s.caps[cap1.TokenSHA256]
	rec.ExpiresAt = pruneNow.Add(-CapPruneGrace - time.Hour)
	rec.MaxExpiresAt = pruneNow.Add(-CapPruneGrace - time.Hour)
	s.mu.Unlock()
	if n, err := s.Prune(); err != nil || n != 1 {
		t.Fatalf("Prune = (%d,%v), want (1,nil)", n, err)
	}
	if _, d := s.AuthorizeOp(tok, "git/test", "acme/demo", OpFetch); d == nil {
		t.Fatal("pruned token must not resurrect")
	}
	tok2, _, err := s.Issue(IssueInput{
		Trace: "t2", Repo: "acme/demo",
		Grants: []Grant{{Entry: "git/test", Ops: []string{OpFetch}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, d := s.AuthorizeOp(tok2, "git/test", "acme/demo", OpFetch); d != nil {
		t.Fatalf("reissued cap must work: %+v", d)
	}
}

// property：随机 caps 集 prune 后 ⊆ 原集、未过宽限/零值永不删、
// 计数=实际删除、幂等、prunedTotal 累计一致。
func TestPrunePropertyInvariants(t *testing.T) {
	rng := rand.New(rand.NewSource(20270102))
	for iter := 0; iter < 200; iter++ {
		n := rng.Intn(24)
		var caps []*Capability
		keep := map[string]bool{}
		for i := 0; i < n; i++ {
			age := time.Duration(rng.Intn(40*24)) * time.Hour
			maxExp := pruneNow.Add(-age)
			if rng.Intn(8) == 0 {
				maxExp = time.Time{}
			}
			status := StatusActive
			var revokedAt time.Time
			if rng.Intn(3) == 0 {
				status = StatusRevoked
				revokedAt = pruneNow.Add(-time.Duration(rng.Intn(40*24)) * time.Hour)
			}
			c := pruneCap(string(rune('a'+i%26))+string(rune('0'+iter%10))+string(rune('A'+i)),
				pruneNow.Add(-age), maxExp, status, revokedAt)
			// token 唯一化，避免 map 覆盖掩盖计数。
			c.TokenSHA256 = c.TokenSHA256[:56] + hex.EncodeToString([]byte{byte(iter), byte(i), 0, 0})
			c.ID = c.TokenSHA256[:12]
			caps = append(caps, c)
			// 独立不变量：零值或未过宽限者必须保留。
			if maxExp.IsZero() || !pruneNow.After(maxExp.Add(CapPruneGrace)) ||
				(status == StatusRevoked && (revokedAt.IsZero() || !pruneNow.After(revokedAt.Add(CapPruneGrace)))) {
				keep[c.ID] = true
			}
		}
		s := pruneStore(t, caps...)
		deleted, err := s.Prune()
		if err != nil {
			t.Fatalf("iter %d: %v", iter, err)
		}
		rest := s.List()
		if deleted != n-len(rest) {
			t.Fatalf("iter %d: deleted=%d n=%d rest=%d", iter, deleted, n, len(rest))
		}
		for _, c := range rest {
			delete(keep, c.ID)
		}
		if len(keep) != 0 {
			t.Fatalf("iter %d: protected caps pruned: %v", iter, keep)
		}
		if again, err := s.Prune(); err != nil || again != 0 {
			t.Fatalf("iter %d: second Prune=(%d,%v), want idempotent 0", iter, again, err)
		}
		if total, prunedTotal := s.CapsStats(); total != len(rest) || prunedTotal != int64(deleted) {
			t.Fatalf("iter %d: CapsStats=(%d,%d) rest=%d deleted=%d", iter, total, prunedTotal, len(rest), deleted)
		}
	}
}
