package actionsdispatch

// Mutation-strengthening tests (PR#4 slow-lane mutation 76.71% -> gate 90%).
// change_kind=api, required classes: unit/integration/contract/regression.
// Every assertion pins an exact value (error identity via errors.Is, exact
// status/health/verdict/counts, exact request fields) so condition-negation,
// boundary (>= vs >), arithmetic and statement-deletion mutants die here
// instead of surviving on err!=nil / health!="ok" style weak checks.
// Existing tests' Then are untouched; this file only adds coverage.

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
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
)

// ---------- validate / Add ----------

func TestMutValidateTableExact(t *testing.T) {
	base := testAccount("acct1")
	cases := []struct {
		name   string
		mutate func(*Account)
		want   string // substring; "" = valid
	}{
		{"valid", func(a *Account) {}, ""},
		{"name one char", func(a *Account) { a.Name = "a" }, ""},
		{"name 100 chars", func(a *Account) { a.Name = strings.Repeat("a", 100) }, ""},
		{"name 101 chars", func(a *Account) { a.Name = strings.Repeat("a", 101) }, "name/owner/repo format"},
		{"name empty", func(a *Account) { a.Name = "" }, "name/owner/repo format"},
		{"name leading dash", func(a *Account) { a.Name = "-abc" }, "name/owner/repo format"},
		{"name leading dot", func(a *Account) { a.Name = ".abc" }, "name/owner/repo format"},
		{"name leading underscore", func(a *Account) { a.Name = "_abc" }, "name/owner/repo format"},
		{"name with space", func(a *Account) { a.Name = "a b" }, "name/owner/repo format"},
		{"name with slash", func(a *Account) { a.Name = "a/b" }, "name/owner/repo format"},
		{"owner empty", func(a *Account) { a.Owner = "" }, "name/owner/repo format"},
		{"owner bad char", func(a *Account) { a.Owner = "own@er" }, "name/owner/repo format"},
		{"repo empty", func(a *Account) { a.Repo = "" }, "name/owner/repo format"},
		{"repo bad char", func(a *Account) { a.Repo = "re po" }, "name/owner/repo format"},
		{"repo dots dashes ok", func(a *Account) { a.Repo = "a.b-c_d" }, ""},
		{"branch empty", func(a *Account) { a.AgentBranch = "" }, "agent_branch required"},
		{"branch spaces only", func(a *Account) { a.AgentBranch = "   " }, "agent_branch required"},
		{"branch inner space", func(a *Account) { a.AgentBranch = "feat x" }, "agent_branch required"},
		{"branch tab", func(a *Account) { a.AgentBranch = "feat\tx" }, "agent_branch required"},
		{"branch newline", func(a *Account) { a.AgentBranch = "feat\nx" }, "agent_branch required"},
		{"branch slash ok", func(a *Account) { a.AgentBranch = "feat/x-1" }, ""},
		{"tokenref empty", func(a *Account) { a.TokenRef = "" }, "token_ref must be cred://<entry>"},
		{"tokenref bare prefix", func(a *Account) { a.TokenRef = "cred://" }, "token_ref must be cred://<entry>"},
		{"tokenref one char entry", func(a *Account) { a.TokenRef = "cred://x" }, ""},
		{"tokenref plain token", func(a *Account) { a.TokenRef = "ghp_plainvalue" }, "token_ref must be cred://<entry>"},
		{"tokenref wrong scheme", func(a *Account) { a.TokenRef = "vault://x" }, "token_ref must be cred://<entry>"},
		{"tokenref space", func(a *Account) { a.TokenRef = "cred://a b" }, "token_ref must be cred://<entry>"},
		{"tokenref newline", func(a *Account) { a.TokenRef = "cred://a\nb" }, "token_ref must be cred://<entry>"},
		{"concurrency -1", func(a *Account) { a.Concurrency = -1 }, "concurrency must be >= 0"},
		{"concurrency 0 unlimited", func(a *Account) { a.Concurrency = 0 }, ""},
		{"concurrency 1", func(a *Account) { a.Concurrency = 1 }, ""},
	}
	for _, c := range cases {
		a := base
		c.mutate(&a)
		err := validate(a)
		if c.want == "" {
			if err != nil {
				t.Errorf("%s: validate err=%v, want nil", c.name, err)
			}
			continue
		}
		if !errors.Is(err, ErrValidation) || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: err=%v, want ErrValidation containing %q", c.name, err, c.want)
		}
	}
}

func TestMutAddResetsRuntimeFieldsAndPersistsExact(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.json")
	s := NewStore(path)
	in := testAccount("owner1")
	in.ID, in.Health, in.Inflight = "preset-id", "ok", 7
	rid, url, verdict := int64(9), "https://x/9", "done"
	fail := time.Now()
	in.LastRunID, in.LastRunURL, in.LastVerdict, in.LastFailAt = &rid, &url, &verdict, &fail
	in.Concurrency, in.Enabled = 3, false
	got, err := s.Add(in)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.ID) != 16 || got.ID == "preset-id" {
		t.Fatalf("ID=%q, want fresh 16-hex", got.ID)
	}
	if _, err := hex.DecodeString(got.ID); err != nil {
		t.Fatalf("ID not hex: %v", err)
	}
	if got.Health != "UNKNOWN" || got.Inflight != 0 || got.LastRunID != nil ||
		got.LastRunURL != nil || got.LastVerdict != nil || got.LastFailAt != nil {
		t.Fatalf("runtime fields not reset: %+v", got)
	}
	if got.Concurrency != 3 || got.Enabled || got.RepoFull() != "owner1/helloworld-1" {
		t.Fatalf("preserved fields wrong: %+v repoFull=%q", got, got.RepoFull())
	}
	if got.CreatedAt.IsZero() || !got.CreatedAt.Equal(got.UpdatedAt) ||
		got.CreatedAt.Location() != time.UTC {
		t.Fatalf("timestamps created=%v updated=%v", got.CreatedAt, got.UpdatedAt)
	}
	second, err := s.Add(testAccount("owner2"))
	if err != nil || second.ID == got.ID {
		t.Fatalf("second=%+v err=%v, IDs must differ", second, err)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("store perm=%v err=%v, want 0600", info.Mode().Perm(), err)
	}
	list, err := NewStore(path).List()
	if err != nil || len(list) != 2 || list[0].ID != got.ID || list[1].ID != second.ID {
		t.Fatalf("reload order/content=%+v err=%v", list, err)
	}
	// Returned slice is a fresh load: mutating it must not touch the store.
	list[0].Name = "tampered"
	again, _ := s.List()
	if again[0].Name != "owner1" {
		t.Fatalf("store mutated via returned slice: %+v", again[0])
	}
}

func TestMutAddDuplicateNeedsAllThreeFields(t *testing.T) {
	s := NewStore(filepath.Join(t.TempDir(), "a.json"))
	if _, err := s.Add(testAccount("dup")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Add(testAccount("dup")); !errors.Is(err, ErrDuplicate) {
		t.Fatalf("exact duplicate err=%v, want ErrDuplicate", err)
	}
	// Partial matches are NOT duplicates (kills && -> || mutants).
	diffRepo := testAccount("dup")
	diffRepo.Repo = "other-repo"
	if _, err := s.Add(diffRepo); err != nil {
		t.Fatalf("same owner+branch, diff repo rejected: %v", err)
	}
	diffBranch := testAccount("dup")
	diffBranch.AgentBranch = "feature-other"
	if _, err := s.Add(diffBranch); err != nil {
		t.Fatalf("same owner+repo, diff branch rejected: %v", err)
	}
	diffOwner := testAccount("other")
	if _, err := s.Add(diffOwner); err != nil {
		t.Fatalf("diff owner, same repo+branch rejected: %v", err)
	}
	if list, _ := s.List(); len(list) != 4 {
		t.Fatalf("stored %d accounts, want exactly 4", len(list))
	}
}

func TestMutStoreCorruptAndMissingFile(t *testing.T) {
	dir := t.TempDir()
	missing := NewStore(filepath.Join(dir, "nope.json"))
	list, err := missing.List()
	if err != nil || list == nil || len(list) != 0 {
		t.Fatalf("missing file list=%v err=%v, want empty non-nil", list, err)
	}
	nullPath := filepath.Join(dir, "null.json")
	if err := os.WriteFile(nullPath, []byte(`{"accounts":null}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if list, err := NewStore(nullPath).List(); err != nil || list == nil || len(list) != 0 {
		t.Fatalf("null accounts list=%v err=%v", list, err)
	}
	for _, raw := range []string{`{not json`, ``, `{"accounts":42}`} {
		p := filepath.Join(dir, "bad.json")
		if err := os.WriteFile(p, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		s := NewStore(p)
		if _, err := s.List(); err == nil || !strings.Contains(err.Error(), "corrupt accounts file") {
			t.Fatalf("raw %q: List err=%v, want corrupt", raw, err)
		}
		if _, err := s.Add(testAccount("x1")); err == nil ||
			!strings.Contains(err.Error(), "corrupt accounts file") {
			t.Fatalf("raw %q: Add err=%v, want corrupt", raw, err)
		}
		if _, err := s.Update("any", Patch{}); err == nil ||
			!strings.Contains(err.Error(), "corrupt accounts file") {
			t.Fatalf("raw %q: Update err=%v, want corrupt", raw, err)
		}
		if err := s.Delete("any"); err == nil ||
			!strings.Contains(err.Error(), "corrupt accounts file") {
			t.Fatalf("raw %q: Delete err=%v, want corrupt", raw, err)
		}
		after, _ := os.ReadFile(p)
		if string(after) != raw {
			t.Fatalf("corrupt file overwritten: %q -> %q", raw, after)
		}
	}
	// Path is a directory: read error, not silently empty.
	if _, err := NewStore(dir).List(); err == nil {
		t.Fatal("directory path List succeeded")
	}
	// Save failure surfaces: parent component is a regular file.
	blocker := filepath.Join(dir, "blocker")
	if err := os.WriteFile(blocker, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := NewStore(filepath.Join(blocker, "a.json")).Add(testAccount("x1")); err == nil {
		t.Fatal("Add under a file parent succeeded")
	}
	// Invalid Add persists nothing.
	p := filepath.Join(dir, "fresh.json")
	bad := testAccount("bad name")
	if _, err := NewStore(p).Add(bad); !errors.Is(err, ErrValidation) {
		t.Fatalf("invalid add err=%v", err)
	}
	if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("invalid add created store file, stat err=%v", err)
	}
}

// ---------- Update / Delete / mutate ----------

func TestMutUpdateEachFieldAndGuards(t *testing.T) {
	s := NewStore(filepath.Join(t.TempDir(), "a.json"))
	a, _ := s.Add(testAccount("upd"))
	other, _ := s.Add(testAccount("other"))
	otherBranch := testAccount("other")
	_ = otherBranch

	if _, err := s.Update("missing-id", Patch{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("update missing err=%v, want ErrNotFound", err)
	}
	// Empty patch is a no-op success, identity fields intact.
	got, err := s.Update(a.ID, Patch{})
	if err != nil || got.Name != a.Name || got.Owner != a.Owner || got.Repo != a.Repo ||
		got.AgentBranch != a.AgentBranch || got.TokenRef != a.TokenRef ||
		got.Concurrency != a.Concurrency || got.Enabled != a.Enabled ||
		!got.CreatedAt.Equal(a.CreatedAt) {
		t.Fatalf("empty patch=%+v err=%v", got, err)
	}
	name, branch, ref, conc, off := "renamed", "feature-new", "cred://github/new", 5, false
	got, err = s.Update(a.ID, Patch{Name: &name, AgentBranch: &branch,
		TokenRef: &ref, Concurrency: &conc, Enabled: &off})
	if err != nil {
		t.Fatal(err)
	}
	if got.Name != "renamed" || got.AgentBranch != "feature-new" ||
		got.TokenRef != "cred://github/new" || got.Concurrency != 5 || got.Enabled ||
		got.Owner != "upd" || got.Repo != "helloworld-1" || got.ID != a.ID ||
		!got.CreatedAt.Equal(a.CreatedAt) || got.UpdatedAt.Before(a.UpdatedAt) {
		t.Fatalf("patched=%+v", got)
	}
	// Self branch re-assert is not a duplicate (kills e.ID != id removal).
	if _, err := s.Update(a.ID, Patch{AgentBranch: &branch}); err != nil {
		t.Fatalf("self-update flagged duplicate: %v", err)
	}
	// Moving onto another account's (owner,repo,branch): same owner needed,
	// so first rename owner is immutable -- use a same-owner pair instead.
	same1, _ := s.Add(func() Account { x := testAccount("same"); x.AgentBranch = "b1"; return x }())
	same2, _ := s.Add(func() Account { x := testAccount("same"); x.AgentBranch = "b2"; return x }())
	b1 := "b1"
	if _, err := s.Update(same2.ID, Patch{AgentBranch: &b1}); !errors.Is(err, ErrDuplicate) {
		t.Fatalf("branch collision err=%v, want ErrDuplicate", err)
	}
	if list, _ := s.List(); true {
		for _, e := range list {
			if e.ID == same2.ID && e.AgentBranch != "b2" {
				t.Fatalf("duplicate update persisted: %+v", e)
			}
			if e.ID == same1.ID && e.AgentBranch != "b1" {
				t.Fatalf("bystander changed: %+v", e)
			}
		}
	}
	_ = other
	// Invalid patches rejected AND not persisted.
	badName, badBranch, badRef, badConc := "bad name", "has space", "plain-token", -2
	for label, p := range map[string]Patch{
		"name": {Name: &badName}, "branch": {AgentBranch: &badBranch},
		"tokenref": {TokenRef: &badRef}, "concurrency": {Concurrency: &badConc},
	} {
		if _, err := s.Update(a.ID, p); !errors.Is(err, ErrValidation) {
			t.Fatalf("invalid patch %s err=%v, want ErrValidation", label, err)
		}
	}
	list, _ := s.List()
	for _, e := range list {
		if e.ID == a.ID && (e.Name != "renamed" || e.AgentBranch != "feature-new" ||
			e.TokenRef != "cred://github/new" || e.Concurrency != 5) {
			t.Fatalf("invalid patch persisted: %+v", e)
		}
	}
}

func TestMutDeleteGuardsAndOrder(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.json")
	s := NewStore(path)
	a, _ := s.Add(testAccount("d1"))
	b, _ := s.Add(testAccount("d2"))
	c, _ := s.Add(testAccount("d3"))
	if err := s.Delete("missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("delete missing err=%v, want ErrNotFound", err)
	}
	if err := s.Delete(b.ID); err != nil {
		t.Fatal(err)
	}
	list, _ := s.List()
	if len(list) != 2 || list[0].ID != a.ID || list[1].ID != c.ID {
		t.Fatalf("after middle delete=%+v, want [d1 d3] order", list)
	}
	if err := s.Delete(b.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second delete err=%v, want ErrNotFound", err)
	}
	// Inflight guard: seed inflight=2 on disk.
	seed := fmt.Sprintf(`{"accounts":[{"id":"busy","name":"busy","owner":"busy","repo":"r","agent_branch":"b","token_ref":"cred://x","concurrency":0,"enabled":true,"health":"ok","inflight":2,"created_at":"2027-01-01T00:00:00Z","updated_at":"2027-01-01T00:00:00Z"}]}`)
	if err := os.WriteFile(path, []byte(seed), 0o600); err != nil {
		t.Fatal(err)
	}
	err := s.Delete("busy")
	if !errors.Is(err, ErrValidation) || !strings.Contains(err.Error(), "2 inflight") {
		t.Fatalf("delete busy err=%v, want ErrValidation with count", err)
	}
	if list, _ := s.List(); len(list) != 1 || list[0].ID != "busy" {
		t.Fatalf("busy account deleted despite guard: %+v", list)
	}
	// mutate: unknown id is a no-op (file bytes unchanged), known id applies.
	before, _ := os.ReadFile(path)
	s.mutate("ghost", func(x *Account) { x.Health = "down" })
	after, _ := os.ReadFile(path)
	if !bytes.Equal(before, after) {
		t.Fatal("mutate(ghost) rewrote the store")
	}
	s.mutate("busy", func(x *Account) { x.Health = "degraded" })
	list, _ = s.List()
	if list[0].Health != "degraded" || list[0].Inflight != 2 {
		t.Fatalf("mutate known=%+v", list[0])
	}
}

// ---------- Pick / occupancy / failTime / health mapping ----------

func mutAcct(id string, conc, inflight int, health string) Account {
	a := testAccount(id)
	a.ID, a.Concurrency, a.Inflight, a.Health = id, conc, inflight, health
	return a
}

func TestMutPickBoundariesAndOrdering(t *testing.T) {
	if got, ok := Pick(nil); ok || got != (Account{}) {
		t.Fatalf("Pick(nil)=%+v,%v want zero,false", got, ok)
	}
	// Health gate: only exact "down" and disabled are excluded.
	for _, h := range []string{"ok", "degraded", "UNKNOWN", "", "DOWN"} {
		if got, ok := Pick([]Account{mutAcct("h", 0, 0, h)}); !ok || got.ID != "h" {
			t.Fatalf("health %q not pickable: %+v %v", h, got, ok)
		}
	}
	if _, ok := Pick([]Account{mutAcct("h", 0, 0, "down")}); ok {
		t.Fatal("down account picked")
	}
	dis := mutAcct("h", 0, 0, "ok")
	dis.Enabled = false
	if _, ok := Pick([]Account{dis}); ok {
		t.Fatal("disabled account picked")
	}
	// Concurrency boundary: inflight == conc-1 in, == conc out, > conc out.
	if _, ok := Pick([]Account{mutAcct("c", 3, 2, "ok")}); !ok {
		t.Fatal("inflight=conc-1 rejected")
	}
	if _, ok := Pick([]Account{mutAcct("c", 3, 3, "ok")}); ok {
		t.Fatal("inflight==conc picked (full)")
	}
	if _, ok := Pick([]Account{mutAcct("c", 3, 4, "ok")}); ok {
		t.Fatal("inflight>conc picked")
	}
	if _, ok := Pick([]Account{mutAcct("c", 1, 0, "ok")}); !ok {
		t.Fatal("conc=1 inflight=0 rejected")
	}
	// Unlimited never full, even at extreme inflight.
	if got, ok := Pick([]Account{mutAcct("u", 0, 100000, "ok")}); !ok || got.ID != "u" {
		t.Fatalf("unlimited at 100k inflight=%+v %v", got, ok)
	}
	// Occupancy ordering, both input orders (kills sort-direction mutants).
	cappedHalf := mutAcct("capped", 2, 1, "ok") // occupancy 0.5
	unlim100 := mutAcct("unlim", 0, 100, "ok")  // occupancy 0.1
	unlim600 := mutAcct("unlim6", 0, 600, "ok") // occupancy 0.6
	quarter := mutAcct("quarter", 4, 1, "ok")   // occupancy 0.25
	for _, pair := range [][2]Account{{cappedHalf, unlim100}, {unlim100, cappedHalf}} {
		if got, _ := Pick(pair[:]); got.ID != "unlim" {
			t.Fatalf("occupancy 0.1 vs 0.5 picked %q, want unlim", got.ID)
		}
	}
	if got, _ := Pick([]Account{unlim600, cappedHalf}); got.ID != "capped" {
		t.Fatalf("occupancy 0.6 vs 0.5 picked %q, want capped", got.ID)
	}
	if got, _ := Pick([]Account{cappedHalf, quarter}); got.ID != "quarter" {
		t.Fatalf("occupancy 0.5 vs 0.25 picked %q, want quarter", got.ID)
	}
	// Equal occupancy: lower inflight wins regardless of input order.
	oneOf2 := mutAcct("one", 2, 1, "ok")
	twoOf4 := mutAcct("two", 4, 2, "ok")
	for _, pair := range [][2]Account{{oneOf2, twoOf4}, {twoOf4, oneOf2}} {
		if got, _ := Pick(pair[:]); got.ID != "one" {
			t.Fatalf("equal occupancy tie picked %q, want one (inflight 1<2)", got.ID)
		}
	}
	// Equal occupancy+inflight: earlier LastFailAt wins; nil (zero) earliest.
	early := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	late := early.Add(time.Hour)
	aEarly := mutAcct("early", 2, 1, "ok")
	aEarly.LastFailAt = &early
	aLate := mutAcct("late", 2, 1, "ok")
	aLate.LastFailAt = &late
	aNever := mutAcct("never", 2, 1, "ok")
	for _, pair := range [][2]Account{{aLate, aEarly}, {aEarly, aLate}} {
		if got, _ := Pick(pair[:]); got.ID != "early" {
			t.Fatalf("fail-time tie picked %q, want early", got.ID)
		}
	}
	if got, _ := Pick([]Account{aEarly, aNever}); got.ID != "never" {
		t.Fatalf("nil fail vs set fail picked %q, want never", got.ID)
	}
	// Full tie: stable, first candidate wins (degraded not deprioritised).
	first := mutAcct("first", 2, 1, "degraded")
	second := mutAcct("second", 2, 1, "ok")
	if got, _ := Pick([]Account{first, second}); got.ID != "first" {
		t.Fatalf("full tie picked %q, want first (stable)", got.ID)
	}
	// Down/disabled/full do not shadow a worse-but-available account.
	busy := mutAcct("busy", 0, 500, "ok")
	if got, ok := Pick([]Account{mutAcct("d", 0, 0, "down"), dis, mutAcct("f", 1, 1, "ok"), busy}); !ok || got.ID != "busy" {
		t.Fatalf("pick among excluded=%+v %v, want busy", got, ok)
	}
}

func TestMutOccupancyFailTimeAccountLevelHealthFor(t *testing.T) {
	if v := occupancy(mutAcct("x", 0, 5, "ok")); v != 0.005 {
		t.Fatalf("unlimited occupancy=%v want 0.005", v)
	}
	if v := occupancy(mutAcct("x", 0, 0, "ok")); v != 0 {
		t.Fatalf("idle unlimited occupancy=%v want 0", v)
	}
	if v := occupancy(mutAcct("x", 4, 1, "ok")); v != 0.25 {
		t.Fatalf("capped occupancy=%v want 0.25", v)
	}
	if v := occupancy(mutAcct("x", 2, 2, "ok")); v != 1 {
		t.Fatalf("full occupancy=%v want 1", v)
	}
	if !failTime(mutAcct("x", 0, 0, "ok")).IsZero() {
		t.Fatal("nil LastFailAt must map to zero time")
	}
	ts := time.Date(2027, 2, 2, 3, 4, 5, 0, time.UTC)
	withFail := mutAcct("x", 0, 0, "ok")
	withFail.LastFailAt = &ts
	if !failTime(withFail).Equal(ts) {
		t.Fatalf("failTime=%v want %v", failTime(withFail), ts)
	}
	for status, want := range map[int]bool{
		401: true, 403: true, 404: true, 429: true,
		200: false, 400: false, 402: false, 405: false, 409: false, 422: false, 500: false, 0: false,
	} {
		if got := accountLevel(&ghError{Status: status, Op: "PUT /x"}); got != want {
			t.Errorf("accountLevel(%d)=%v want %v", status, got, want)
		}
		if got := accountLevel(fmt.Errorf("wrap: %w", &ghError{Status: status})); got != want {
			t.Errorf("accountLevel(wrapped %d)=%v want %v", status, got, want)
		}
	}
	if accountLevel(errors.New("boom")) || accountLevel(nil) {
		t.Fatal("non-ghError must not be account-level")
	}
	if h := healthFor(&ghError{Status: 429}); h != "degraded" {
		t.Fatalf("healthFor(429)=%q want degraded", h)
	}
	for _, st := range []int{401, 403, 404, 400, 500} {
		if h := healthFor(&ghError{Status: st}); h != "down" {
			t.Fatalf("healthFor(%d)=%q want down", st, h)
		}
	}
	if h := healthFor(errors.New("net")); h != "down" {
		t.Fatalf("healthFor(non-gh)=%q want down", h)
	}
	if e := (&ghError{Status: 429, Op: "PUT /repos/a/b"}).Error(); e != "github PUT /repos/a/b: HTTP 429" {
		t.Fatalf("ghError.Error=%q", e)
	}
	// base()/client() defaults and trimming.
	if b := (&Dispatcher{}).base(); b != "https://api.github.com" {
		t.Fatalf("default base=%q", b)
	}
	if b := (&Dispatcher{GitHubBase: "https://example.test/"}).base(); b != "https://example.test" {
		t.Fatalf("trimmed base=%q", b)
	}
	if b := (&Dispatcher{GitHubBase: "https://example.test"}).base(); b != "https://example.test" {
		t.Fatalf("base=%q", b)
	}
	if c := (&Dispatcher{}).client(); c == nil || c.Timeout != 30*time.Second {
		t.Fatalf("default client timeout=%v want 30s", c)
	}
	custom := &http.Client{Timeout: time.Second}
	if c := (&Dispatcher{HTTPClient: custom}).client(); c != custom {
		t.Fatal("custom HTTP client not preserved")
	}
	// NewDispatchID shape.
	id1, id2 := NewDispatchID("task-9"), NewDispatchID("task-9")
	if !strings.HasPrefix(id1, "task-9-") || len(id1) != len("task-9-")+8 || id1 == id2 {
		t.Fatalf("dispatch ids %q %q", id1, id2)
	}
	if _, err := hex.DecodeString(id1[len("task-9-"):]); err != nil {
		t.Fatalf("dispatch id suffix not hex: %v", err)
	}
}

// ---------- Dispatcher fake GitHub ----------

type mutReq struct {
	Method, Path, Auth, Accept, ContentType string
	Body                                    []byte
}

type mutFake struct {
	mu             sync.Mutex
	reqs           []mutReq
	putStatus      map[string]int // owner -> status (default 201)
	putBody        string         // default commit sha headsha1
	existingStatus int            // GET contents (default 404)
	existingSHA    string
	runsBodies     []string // successive runs-list bodies; last repeats
	runsStatus     int      // default 200
	artifactsBody  string
	artifactsCode  int // default 200
	dlStatus       int // default 200
	dlBody         []byte
	onPut          func(owner string)
}

func mutZip(entries map[string]string) []byte {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range entries {
		fw, _ := zw.Create(name)
		_, _ = io.WriteString(fw, body)
	}
	_ = zw.Close()
	return buf.Bytes()
}

func (f *mutFake) setEnvelope(taskID, verdict string) {
	f.dlBody = mutZip(map[string]string{
		"envelope.json": fmt.Sprintf(`{"task_id":%q,"verdict":%q}`, taskID, verdict)})
}

func (f *mutFake) handler(t *testing.T) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		f.reqs = append(f.reqs, mutReq{r.Method, r.URL.RequestURI(),
			r.Header.Get("Authorization"), r.Header.Get("Accept"),
			r.Header.Get("Content-Type"), body})
		f.mu.Unlock()
		p := r.URL.Path
		switch {
		case p == "/dl/7":
			code := f.dlStatus
			if code == 0 {
				code = 200
			}
			w.WriteHeader(code)
			_, _ = w.Write(f.dlBody)
		case r.Method == http.MethodPut && strings.Contains(p, "/contents/tasks/"):
			owner := strings.Split(p, "/")[2]
			if f.onPut != nil {
				f.onPut(owner)
			}
			if code := f.putStatus[owner]; code != 0 {
				w.WriteHeader(code)
				fmt.Fprint(w, `{"message":"err"}`)
				return
			}
			w.WriteHeader(201)
			if f.putBody != "" {
				fmt.Fprint(w, f.putBody)
			} else {
				fmt.Fprint(w, `{"commit":{"sha":"headsha1"}}`)
			}
		case r.Method == http.MethodGet && strings.Contains(p, "/contents/tasks/"):
			code := f.existingStatus
			if code == 0 {
				code = 404
			}
			w.WriteHeader(code)
			if code == 200 {
				fmt.Fprintf(w, `{"sha":%q}`, f.existingSHA)
			} else {
				fmt.Fprint(w, `{"message":"not found"}`)
			}
		case strings.HasSuffix(p, "/artifacts"):
			code := f.artifactsCode
			if code == 0 {
				code = 200
			}
			w.WriteHeader(code)
			if f.artifactsBody != "" {
				fmt.Fprint(w, f.artifactsBody)
			} else {
				fmt.Fprintf(w, `{"artifacts":[{"id":7,"name":"envelope","archive_download_url":"http://%s/dl/7"}]}`, r.Host)
			}
		case strings.Contains(p, "/actions/runs"):
			code := f.runsStatus
			if code == 0 {
				code = 200
			}
			w.WriteHeader(code)
			if code != 200 {
				fmt.Fprint(w, `{"message":"err"}`)
				return
			}
			f.mu.Lock()
			idx := 0
			for _, q := range f.reqs {
				if strings.Contains(q.Path, "/actions/runs") && !strings.HasSuffix(strings.Split(q.Path, "?")[0], "/artifacts") {
					idx++
				}
			}
			f.mu.Unlock()
			bodies := f.runsBodies
			if len(bodies) == 0 {
				bodies = []string{`{"workflow_runs":[{"id":99,"status":"completed","conclusion":"success","head_sha":"headsha1","html_url":"https://example/run/99"}]}`}
			}
			if idx-1 >= len(bodies) {
				idx = len(bodies)
			}
			fmt.Fprint(w, bodies[idx-1])
		default:
			w.WriteHeader(404)
			fmt.Fprint(w, `{"message":"not found"}`)
		}
	})
}

func (f *mutFake) count(method, substr string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, q := range f.reqs {
		if q.Method == method && strings.Contains(q.Path, substr) {
			n++
		}
	}
	return n
}

func (f *mutFake) puts() []mutReq {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []mutReq
	for _, q := range f.reqs {
		if q.Method == http.MethodPut {
			out = append(out, q)
		}
	}
	return out
}

func mutSetup(t *testing.T, f *mutFake, names ...string) (*Store, *Dispatcher, []Account) {
	t.Helper()
	srv := httptest.NewServer(f.handler(t))
	t.Cleanup(srv.Close)
	store := NewStore(filepath.Join(t.TempDir(), "a.json"))
	var accts []Account
	for _, n := range names {
		a, err := store.Add(testAccount(n))
		if err != nil {
			t.Fatal(err)
		}
		accts = append(accts, a)
	}
	d := &Dispatcher{Store: store, GitHubBase: srv.URL,
		PollInterval: time.Millisecond, MaxPolls: 5,
		ResolveToken: func(ctx context.Context, ref, repo, branch string) (string, error) {
			return "tok-value", nil
		}}
	return store, d, accts
}

func mutByID(t *testing.T, s *Store, id string) Account {
	t.Helper()
	list, err := s.List()
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range list {
		if a.ID == id {
			return a
		}
	}
	t.Fatalf("account %s not in store", id)
	return Account{}
}

func TestMutDispatchNotConfiguredAndNoAccount(t *testing.T) {
	ctx := context.Background()
	for label, d := range map[string]*Dispatcher{
		"nil store":    {ResolveToken: func(context.Context, string, string, string) (string, error) { return "t", nil }},
		"nil resolver": {Store: NewStore(filepath.Join(t.TempDir(), "a.json"))},
		"both nil":     {},
	} {
		res, err := d.Dispatch(ctx, "task-x", "book")
		if err == nil || !strings.Contains(err.Error(), "dispatcher not configured") || res.Attempts != 0 {
			t.Fatalf("%s Dispatch res=%+v err=%v", label, res, err)
		}
		if _, err := d.DispatchTo(ctx, "id", "disp", "task-x", "book"); err == nil ||
			!strings.Contains(err.Error(), "dispatcher not configured") {
			t.Fatalf("%s DispatchTo err=%v", label, err)
		}
	}
	// No pickable account: exact ErrNoAccount, failed verdict, zero attempts.
	f := &mutFake{}
	f.setEnvelope("task-x", "done")
	_, d, _ := mutSetup(t, f)
	res, err := d.Dispatch(ctx, "task-x", "book")
	if !errors.Is(err, ErrNoAccount) || res.Verdict != "failed" || res.Attempts != 0 ||
		res.TaskID != "task-x" || !strings.HasPrefix(res.DispatchID, "task-x-") {
		t.Fatalf("empty dispatch res=%+v err=%v", res, err)
	}
	store2, d2, accts := mutSetup(t, f, "offacct", "downacct", "fullacct")
	off := false
	_, _ = store2.Update(accts[0].ID, Patch{Enabled: &off})
	store2.mutate(accts[1].ID, func(a *Account) { a.Health = "down" })
	one := 1
	_, _ = store2.Update(accts[2].ID, Patch{Concurrency: &one})
	store2.mutate(accts[2].ID, func(a *Account) { a.Inflight = 1 })
	res, err = d2.Dispatch(ctx, "task-x", "book")
	if !errors.Is(err, ErrNoAccount) || res.Attempts != 0 || f.count(http.MethodPut, "/contents/") != 0 {
		t.Fatalf("all-unavailable res=%+v err=%v puts=%d", res, err, f.count(http.MethodPut, "/contents/"))
	}
}

func TestMutDispatchAccountLevelSwitchTable(t *testing.T) {
	for _, status := range []int{401, 403, 404, 429} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			f := &mutFake{putStatus: map[string]int{"badacct": status}}
			f.setEnvelope("task-s", "done")
			store, d, accts := mutSetup(t, f, "badacct", "goodacct")
			res, err := d.Dispatch(context.Background(), "task-s", "book")
			if err != nil || res.Verdict != "done" || res.Attempts != 2 ||
				res.AccountID != accts[1].ID || res.Account != "goodacct" ||
				res.RunID != 99 || res.RunURL != "https://example/run/99" || res.HeadSHA != "headsha1" {
				t.Fatalf("status %d res=%+v err=%v", status, res, err)
			}
			bad := mutByID(t, store, accts[0].ID)
			wantHealth := "down"
			if status == 429 {
				wantHealth = "degraded"
			}
			if bad.Health != wantHealth || bad.LastFailAt == nil || bad.Inflight != 0 {
				t.Fatalf("status %d bad account=%+v want health %q", status, bad, wantHealth)
			}
			good := mutByID(t, store, accts[1].ID)
			if good.Health != "ok" || good.Inflight != 0 || good.LastVerdict == nil ||
				*good.LastVerdict != "done" || good.LastRunID == nil || *good.LastRunID != 99 ||
				good.LastRunURL == nil || *good.LastRunURL != "https://example/run/99" {
				t.Fatalf("status %d good account=%+v", status, good)
			}
			if puts := f.puts(); len(puts) != 2 ||
				!strings.Contains(puts[0].Path, "/repos/badacct/") ||
				!strings.Contains(puts[1].Path, "/repos/goodacct/") {
				t.Fatalf("status %d puts=%+v", status, puts)
			}
		})
	}
}

func TestMutDispatchNonAccountLevelNoSwitch(t *testing.T) {
	for _, status := range []int{400, 409, 422, 500} {
		f := &mutFake{putStatus: map[string]int{"badacct": status}}
		f.setEnvelope("task-n", "done")
		store, d, accts := mutSetup(t, f, "badacct", "goodacct")
		res, err := d.Dispatch(context.Background(), "task-n", "book")
		var ge *ghError
		if !errors.As(err, &ge) || ge.Status != status {
			t.Fatalf("status %d err=%v, want ghError %d", status, err, status)
		}
		if res.Attempts != 1 || res.Verdict != "failed" || res.AccountID != accts[0].ID ||
			!strings.Contains(res.Detail, fmt.Sprintf("HTTP %d", status)) {
			t.Fatalf("status %d res=%+v", status, res)
		}
		if n := f.count(http.MethodPut, "/repos/goodacct/"); n != 0 {
			t.Fatalf("status %d switched accounts (%d good puts)", status, n)
		}
		if bad := mutByID(t, store, accts[0].ID); bad.Health != "down" ||
			bad.LastFailAt == nil || bad.Inflight != 0 {
			t.Fatalf("status %d bad=%+v", status, bad)
		}
	}
}

func TestMutDispatchAllAccountsFailAndResolveFail(t *testing.T) {
	ctx := context.Background()
	f := &mutFake{putStatus: map[string]int{"a1": 401, "a2": 429}}
	f.setEnvelope("task-a", "done")
	store, d, accts := mutSetup(t, f, "a1", "a2")
	res, err := d.Dispatch(ctx, "task-a", "book")
	var ge *ghError
	if !errors.As(err, &ge) || ge.Status != 429 {
		t.Fatalf("all-fail err=%v, want last ghError 429", err)
	}
	if res.Verdict != "failed" || res.Attempts != 2 || res.Detail != "all accounts failed" {
		t.Fatalf("all-fail res=%+v", res)
	}
	if mutByID(t, store, accts[0].ID).Health != "down" ||
		mutByID(t, store, accts[1].ID).Health != "degraded" {
		t.Fatalf("all-fail healths %q/%q", mutByID(t, store, accts[0].ID).Health,
			mutByID(t, store, accts[1].ID).Health)
	}
	// Resolve failure switches; resolver receives exact ref/repo/branch.
	f2 := &mutFake{}
	f2.setEnvelope("task-r", "done")
	store2, d2, accts2 := mutSetup(t, f2, "r1", "r2")
	var seen [][3]string
	d2.ResolveToken = func(ctx context.Context, ref, repo, branch string) (string, error) {
		seen = append(seen, [3]string{ref, repo, branch})
		if ref == "cred://github/r1" {
			return "", errors.New("vault locked")
		}
		return "tok2", nil
	}
	res, err = d2.Dispatch(ctx, "task-r", "book")
	if err != nil || res.Verdict != "done" || res.Attempts != 2 || res.AccountID != accts2[1].ID {
		t.Fatalf("resolve-switch res=%+v err=%v", res, err)
	}
	wantSeen := [][3]string{
		{"cred://github/r1", "r1/helloworld-1", "feature-agent-test"},
		{"cred://github/r2", "r2/helloworld-1", "feature-agent-test"},
	}
	if fmt.Sprint(seen) != fmt.Sprint(wantSeen) {
		t.Fatalf("resolver args=%v want %v", seen, wantSeen)
	}
	if a := mutByID(t, store2, accts2[0].ID); a.Health != "down" || a.LastFailAt == nil || a.Inflight != 0 {
		t.Fatalf("resolve-failed account=%+v", a)
	}
	// Single account resolve failure: errResolve identity, ref named, no PUT.
	f3 := &mutFake{}
	f3.setEnvelope("task-r", "done")
	_, d3, accts3 := mutSetup(t, f3, "only")
	d3.ResolveToken = func(context.Context, string, string, string) (string, error) {
		return "", errors.New("nope")
	}
	res, err = d3.Dispatch(ctx, "task-r", "book")
	if !errors.Is(err, errResolve) || !strings.Contains(err.Error(), "cred://github/only") {
		t.Fatalf("single resolve err=%v", err)
	}
	if res.Attempts != 1 || res.Verdict != "failed" || res.AccountID != accts3[0].ID ||
		f3.count(http.MethodPut, "/contents/") != 0 {
		t.Fatalf("single resolve res=%+v puts=%d", res, f3.count(http.MethodPut, "/contents/"))
	}
	if strings.Contains(fmt.Sprintf("%+v %v", res, err), "tok-value") {
		t.Fatal("token leaked into result/error")
	}
}

func TestMutDispatchContextCancelStopsSwitching(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	f := &mutFake{putStatus: map[string]int{"c1": 401}}
	f.setEnvelope("task-c", "done")
	f.onPut = func(owner string) {
		if owner == "c1" {
			cancel()
		}
	}
	_, d, _ := mutSetup(t, f, "c1", "c2")
	res, err := d.Dispatch(ctx, "task-c", "book")
	if !errors.Is(err, context.Canceled) || res.Attempts != 1 {
		t.Fatalf("cancel res=%+v err=%v, want context.Canceled after 1 attempt", res, err)
	}
	if n := f.count(http.MethodPut, "/repos/c2/"); n != 0 {
		t.Fatalf("dispatched to c2 after cancel (%d puts)", n)
	}
}

func TestMutPushTaskRequestContract(t *testing.T) {
	ctx := context.Background()
	// Existing file: sha forwarded; exact branch/message/content/headers.
	f := &mutFake{existingStatus: 200, existingSHA: "existingsha42"}
	f.setEnvelope("task-p", "done")
	store, d, accts := mutSetup(t, f, "pusher")
	inflightDuringPut := -1
	f.onPut = func(owner string) {
		inflightDuringPut = mutByID(t, store, accts[0].ID).Inflight
	}
	res, err := d.Dispatch(ctx, "task-p", "exact task book\nline2")
	if err != nil || res.Verdict != "done" {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	puts := f.puts()
	if len(puts) != 1 {
		t.Fatalf("puts=%d", len(puts))
	}
	put := puts[0]
	if put.Auth != "Bearer tok-value" || put.Accept != "application/vnd.github+json" ||
		put.ContentType != "application/json" {
		t.Fatalf("put headers auth=%q accept=%q ct=%q", put.Auth, put.Accept, put.ContentType)
	}
	if !strings.HasPrefix(put.Path, "/repos/pusher/helloworld-1/contents/tasks/task-p-") ||
		!strings.HasSuffix(put.Path, ".md") {
		t.Fatalf("put path=%q", put.Path)
	}
	var body map[string]any
	if err := json.Unmarshal(put.Body, &body); err != nil {
		t.Fatal(err)
	}
	if body["branch"] != "feature-agent-test" || body["sha"] != "existingsha42" {
		t.Fatalf("put body branch/sha=%v/%v", body["branch"], body["sha"])
	}
	if msg, _ := body["message"].(string); !strings.HasPrefix(msg, "actions dispatch task-p-") {
		t.Fatalf("put message=%q", msg)
	}
	decoded, err := base64.StdEncoding.DecodeString(body["content"].(string))
	if err != nil || string(decoded) != "exact task book\nline2" {
		t.Fatalf("put content=%q err=%v", decoded, err)
	}
	if inflightDuringPut != 1 {
		t.Fatalf("inflight during PUT=%d, want exactly 1", inflightDuringPut)
	}
	if a := mutByID(t, store, accts[0].ID); a.Inflight != 0 {
		t.Fatalf("inflight after dispatch=%d, want 0", a.Inflight)
	}
	// No existing file (GET 404): sha key absent entirely.
	f2 := &mutFake{}
	f2.setEnvelope("task-p", "done")
	_, d2, _ := mutSetup(t, f2, "pusher")
	if _, err := d2.Dispatch(ctx, "task-p", "book"); err != nil {
		t.Fatal(err)
	}
	body = nil
	if err := json.Unmarshal(f2.puts()[0].Body, &body); err != nil {
		t.Fatal(err)
	}
	if _, present := body["sha"]; present {
		t.Fatalf("sha present without existing file: %v", body)
	}
	// GET existing uses ?ref=<branch>.
	foundRef := false
	f2.mu.Lock()
	for _, q := range f2.reqs {
		if q.Method == http.MethodGet && strings.Contains(q.Path, "/contents/tasks/") &&
			strings.Contains(q.Path, "ref=feature-agent-test") {
			foundRef = true
		}
	}
	f2.mu.Unlock()
	if !foundRef {
		t.Fatal("existing-file GET missing ref=feature-agent-test")
	}
}

func TestMutPushTaskBadResponses(t *testing.T) {
	ctx := context.Background()
	for label, putBody := range map[string]string{
		"no commit sha": `{"commit":{"sha":""}}`,
		"empty object":  `{}`,
		"malformed":     `{oops`,
	} {
		f := &mutFake{putBody: putBody}
		f.setEnvelope("task-b", "done")
		store, d, accts := mutSetup(t, f, "badpush", "spare")
		res, err := d.Dispatch(ctx, "task-b", "book")
		if err == nil || res.Attempts != 1 || res.Verdict != "failed" {
			t.Fatalf("%s res=%+v err=%v, want 1 failed attempt", label, res, err)
		}
		if label == "no commit sha" && !strings.Contains(err.Error(), "no commit sha") {
			t.Fatalf("%s err=%v", label, err)
		}
		if n := f.count(http.MethodPut, "/repos/spare/"); n != 0 {
			t.Fatalf("%s switched accounts on non-account error", label)
		}
		if a := mutByID(t, store, accts[0].ID); a.Health != "down" || a.Inflight != 0 {
			t.Fatalf("%s account=%+v", label, a)
		}
	}
}

func TestMutPollRunSemantics(t *testing.T) {
	ctx := context.Background()
	completed := `{"workflow_runs":[{"id":99,"status":"completed","conclusion":"success","head_sha":"headsha1","html_url":"https://example/run/99"}]}`
	running := `{"workflow_runs":[{"id":98,"status":"in_progress","conclusion":"","head_sha":"headsha1","html_url":"https://example/run/98"}]}`
	wrongSHA := `{"workflow_runs":[{"id":97,"status":"completed","conclusion":"success","head_sha":"othersha","html_url":"https://example/run/97"}]}`
	// in_progress and wrong-sha completed are both skipped; 3rd poll wins.
	f := &mutFake{runsBodies: []string{running, wrongSHA, completed}}
	f.setEnvelope("task-poll", "done")
	_, d, _ := mutSetup(t, f, "poller")
	res, err := d.Dispatch(ctx, "task-poll", "book")
	if err != nil || res.Verdict != "done" || res.RunID != 99 {
		t.Fatalf("poll res=%+v err=%v", res, err)
	}
	if n := f.count(http.MethodGet, "/actions/runs?head_sha=headsha1"); n != 3 {
		t.Fatalf("runs polls=%d, want exactly 3", n)
	}
	// Poll budget exhausted: unverified, nil error, exact poll count.
	f2 := &mutFake{runsBodies: []string{running}}
	f2.setEnvelope("task-poll", "done")
	store2, d2, accts2 := mutSetup(t, f2, "poller")
	d2.MaxPolls = 2
	res, err = d2.Dispatch(ctx, "task-poll", "book")
	if err != nil || res.Verdict != "unverified" || res.RunID != 0 ||
		!strings.Contains(res.Detail, "poll budget") {
		t.Fatalf("budget res=%+v err=%v", res, err)
	}
	if n := f2.count(http.MethodGet, "/actions/runs?"); n != 2 {
		t.Fatalf("budget polls=%d, want exactly MaxPolls=2", n)
	}
	if a := mutByID(t, store2, accts2[0].ID); a.Health != "UNKNOWN" || a.Inflight != 0 ||
		a.LastVerdict != nil || a.LastRunID != nil {
		t.Fatalf("poll-timeout account projection=%+v, want untouched UNKNOWN", a)
	}
	// Runs endpoint error: unverified (never switch, never fake failed).
	f3 := &mutFake{runsStatus: 500}
	f3.setEnvelope("task-poll", "done")
	_, d3, _ := mutSetup(t, f3, "poller", "spare")
	res, err = d3.Dispatch(ctx, "task-poll", "book")
	if err != nil || res.Verdict != "unverified" || res.Attempts != 1 ||
		!strings.Contains(res.Detail, "HTTP 500") {
		t.Fatalf("runs-500 res=%+v err=%v", res, err)
	}
	if n := f3.count(http.MethodPut, "/repos/spare/"); n != 0 {
		t.Fatal("switched account on poll error")
	}
	// Empty runs list within budget also unverified.
	f4 := &mutFake{runsBodies: []string{`{"workflow_runs":[]}`}}
	f4.setEnvelope("task-poll", "done")
	_, d4, _ := mutSetup(t, f4, "poller")
	d4.MaxPolls = 1
	res, err = d4.Dispatch(ctx, "task-poll", "book")
	if err != nil || res.Verdict != "unverified" || f4.count(http.MethodGet, "/actions/runs?") != 1 {
		t.Fatalf("empty-runs res=%+v err=%v", res, err)
	}
}

func TestMutEnvelopeVerdictsAndFailures(t *testing.T) {
	ctx := context.Background()
	// done/blocked/unverified returned as-is; blocked never switches.
	for _, verdict := range []string{"done", "blocked", "unverified"} {
		f := &mutFake{}
		f.setEnvelope("task-e", verdict)
		store, d, accts := mutSetup(t, f, "env1", "spare")
		res, err := d.Dispatch(ctx, "task-e", "book")
		if err != nil || res.Verdict != verdict || res.Attempts != 1 || res.RunID != 99 {
			t.Fatalf("verdict %s res=%+v err=%v", verdict, res, err)
		}
		if n := f.count(http.MethodPut, "/repos/spare/"); n != 0 {
			t.Fatalf("verdict %s switched accounts", verdict)
		}
		a := mutByID(t, store, accts[0].ID)
		wantHealth := "UNKNOWN"
		if verdict == "done" {
			wantHealth = "ok"
		}
		if a.Health != wantHealth || a.LastVerdict == nil || *a.LastVerdict != verdict ||
			a.LastRunID == nil || *a.LastRunID != 99 || a.Inflight != 0 {
			t.Fatalf("verdict %s account=%+v want health %q", verdict, a, wantHealth)
		}
	}
	// Empty task_id in envelope is accepted (anchor only when present).
	f := &mutFake{}
	f.dlBody = mutZip(map[string]string{"envelope.json": `{"task_id":"","verdict":"done"}`})
	_, d, _ := mutSetup(t, f, "env1")
	if res, err := d.Dispatch(ctx, "task-e", "book"); err != nil || res.Verdict != "done" {
		t.Fatalf("empty task_id res=%+v err=%v", res, err)
	}
	// Nested envelope.json path accepted; session-named artifact accepted.
	f = &mutFake{}
	f.dlBody = mutZip(map[string]string{"out/envelope.json": `{"task_id":"task-e","verdict":"blocked"}`})
	_, d, _ = mutSetup(t, f, "env1")
	if res, _ := d.Dispatch(ctx, "task-e", "book"); res.Verdict != "blocked" {
		t.Fatalf("nested envelope res=%+v", res)
	}
	// Failure shapes: all unverified, attempts 1, run recorded, detail pinned.
	cases := []struct {
		label  string
		setup  func(f *mutFake)
		detail string
	}{
		{"unknown verdict", func(f *mutFake) { f.setEnvelope("task-e", "failed") }, `verdict "failed" unknown`},
		{"empty verdict", func(f *mutFake) { f.setEnvelope("task-e", "") }, `verdict "" unknown`},
		{"task mismatch", func(f *mutFake) { f.setEnvelope("other", "done") }, "task_id mismatch"},
		{"malformed json", func(f *mutFake) {
			f.dlBody = mutZip(map[string]string{"envelope.json": "{oops"})
		}, "envelope malformed"},
		{"no envelope in zip", func(f *mutFake) {
			f.dlBody = mutZip(map[string]string{"other.json": `{"verdict":"done"}`})
		}, "envelope.json missing"},
		{"envelope.json.bak only", func(f *mutFake) {
			f.dlBody = mutZip(map[string]string{"envelope.json.bak": `{"task_id":"task-e","verdict":"done"}`})
		}, "envelope.json missing"},
		{"not a zip", func(f *mutFake) { f.dlBody = []byte("plain text") }, "artifact not a zip"},
		{"download 404", func(f *mutFake) { f.setEnvelope("task-e", "done"); f.dlStatus = 404 }, "HTTP 404"},
		{"artifacts 500", func(f *mutFake) { f.setEnvelope("task-e", "done"); f.artifactsCode = 500 }, "HTTP 500"},
		{"no artifacts", func(f *mutFake) { f.artifactsBody = `{"artifacts":[]}` }, "envelope artifact missing"},
		{"unrelated artifact only", func(f *mutFake) {
			f.artifactsBody = `{"artifacts":[{"id":1,"name":"logs","archive_download_url":"http://127.0.0.1/dl/7"}]}`
		}, "envelope artifact missing"},
	}
	for _, c := range cases {
		f := &mutFake{}
		c.setup(f)
		store, d, accts := mutSetup(t, f, "env1", "spare")
		res, err := d.Dispatch(ctx, "task-e", "book")
		if err != nil || res.Verdict != "unverified" || res.Attempts != 1 ||
			res.RunID != 99 || !strings.Contains(res.Detail, c.detail) {
			t.Fatalf("%s res=%+v err=%v, want unverified detail~%q", c.label, res, err, c.detail)
		}
		if n := f.count(http.MethodPut, "/repos/spare/"); n != 0 {
			t.Fatalf("%s switched accounts", c.label)
		}
		a := mutByID(t, store, accts[0].ID)
		if a.LastVerdict == nil || *a.LastVerdict != "unverified" || a.Health != "UNKNOWN" ||
			a.Inflight != 0 {
			t.Fatalf("%s account=%+v", c.label, a)
		}
	}
	// session-named artifact is collected.
	f = &mutFake{}
	f.setEnvelope("task-e", "done")
	// artifactsBody needs the live host; use a placeholder-free handler trick:
	// name check happens before download, so point at this server via setup below.
	store, d, accts := mutSetup(t, f, "env1")
	_ = store
	_ = accts
	// Rewrite artifacts body with the dispatcher's base host.
	f.artifactsBody = fmt.Sprintf(`{"artifacts":[{"id":7,"name":"session-result","archive_download_url":%q}]}`,
		d.GitHubBase+"/dl/7")
	if res, err := d.Dispatch(ctx, "task-e", "book"); err != nil || res.Verdict != "done" {
		t.Fatalf("session artifact res=%+v err=%v", res, err)
	}
}

func TestMutDispatchToSemantics(t *testing.T) {
	ctx := context.Background()
	f := &mutFake{}
	f.setEnvelope("task-t", "done")
	store, d, accts := mutSetup(t, f, "t1", "t2")
	// Unknown account: ErrNotFound, ids echoed, failed verdict.
	res, err := d.DispatchTo(ctx, "ghost", "disp-1", "task-t", "book")
	if !errors.Is(err, ErrNotFound) || res.DispatchID != "disp-1" || res.TaskID != "task-t" ||
		res.Verdict != "failed" {
		t.Fatalf("DispatchTo ghost res=%+v err=%v", res, err)
	}
	// Disabled: ErrValidation, resolver never called, no PUT.
	off := false
	_, _ = store.Update(accts[0].ID, Patch{Enabled: &off})
	resolverCalls := 0
	d.ResolveToken = func(context.Context, string, string, string) (string, error) {
		resolverCalls++
		return "tok", nil
	}
	res, err = d.DispatchTo(ctx, accts[0].ID, "disp-2", "task-t", "book")
	if !errors.Is(err, ErrValidation) || !strings.Contains(err.Error(), "account disabled") ||
		res.AccountID != accts[0].ID || res.Verdict != "failed" || resolverCalls != 0 ||
		f.count(http.MethodPut, "/contents/") != 0 {
		t.Fatalf("DispatchTo disabled res=%+v err=%v resolver=%d", res, err, resolverCalls)
	}
	// Down + full but enabled: DispatchTo still tries exactly that account.
	store.mutate(accts[1].ID, func(a *Account) { a.Health = "down"; a.Inflight = 9 })
	res, err = d.DispatchTo(ctx, accts[1].ID, "disp-3", "task-t", "book")
	if err != nil || res.Verdict != "done" || res.Attempts != 1 || res.AccountID != accts[1].ID ||
		res.DispatchID != "disp-3" {
		t.Fatalf("DispatchTo down/full res=%+v err=%v", res, err)
	}
	// 401 on the named account: no switching to the other account.
	f2 := &mutFake{putStatus: map[string]int{"t1": 401}}
	f2.setEnvelope("task-t", "done")
	_, d2, accts2 := mutSetup(t, f2, "t1", "t2")
	res, err = d2.DispatchTo(ctx, accts2[0].ID, "disp-4", "task-t", "book")
	var ge *ghError
	if !errors.As(err, &ge) || ge.Status != 401 || res.Attempts != 1 ||
		f2.count(http.MethodPut, "/repos/t2/") != 0 {
		t.Fatalf("DispatchTo 401 res=%+v err=%v", res, err)
	}
}

func TestMutGHTransportEdges(t *testing.T) {
	ctx := context.Background()
	var gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		switch r.URL.Path {
		case "/ok299":
			w.WriteHeader(299)
			fmt.Fprint(w, `{"v":1}`)
		case "/err300":
			w.WriteHeader(300)
		case "/nocontent":
			w.WriteHeader(204)
		case "/badjson":
			fmt.Fprint(w, `{oops`)
		}
	}))
	defer srv.Close()
	d := &Dispatcher{GitHubBase: srv.URL}
	var out struct {
		V int `json:"v"`
	}
	if err := d.gh(ctx, "tok9", http.MethodGet, "/ok299", nil, &out); err != nil || out.V != 1 {
		t.Fatalf("299 err=%v out=%+v", err, out)
	}
	if gotAuth != "Bearer tok9" {
		t.Fatalf("auth=%q", gotAuth)
	}
	var ge *ghError
	if err := d.gh(ctx, "tok9", http.MethodGet, "/err300", nil, nil); !errors.As(err, &ge) || ge.Status != 300 {
		t.Fatalf("300 err=%v, want ghError 300", err)
	}
	if err := d.gh(ctx, "tok9", http.MethodGet, "/nocontent", nil, nil); err != nil {
		t.Fatalf("204 err=%v", err)
	}
	if err := d.gh(ctx, "tok9", http.MethodGet, "/badjson", nil, &out); err == nil {
		t.Fatal("malformed JSON accepted")
	}
	if err := d.gh(ctx, "tok9", http.MethodPost, "/ok299", make(chan int), nil); err == nil {
		t.Fatal("unmarshalable body accepted")
	}
	if err := d.gh(ctx, "tok9", "GE T", "/ok299", nil, nil); err == nil {
		t.Fatal("invalid method accepted")
	}
	// collectEnvelope/downloadEnvelope direct error identity.
	f := &mutFake{dlStatus: 403}
	f.setEnvelope("task-e", "done")
	_, d2, accts := mutSetup(t, f, "env1")
	if _, err := d2.downloadEnvelope(ctx, "tok", d2.GitHubBase+"/dl/7", "task-e"); !errors.As(err, &ge) || ge.Status != 403 {
		t.Fatalf("download 403 err=%v", err)
	}
	if _, err := d2.downloadEnvelope(ctx, "tok", "://bad-url", "task-e"); err == nil {
		t.Fatal("bad download URL accepted")
	}
	_ = accts
}
