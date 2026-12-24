package credtools

import (
	"encoding/json"
	"strings"
	"testing"
)

func selfFixture() CapabilitySelf {
	return CapabilitySelf{
		ID:     "0123456789ab",
		Kind:   "git",
		Repo:   "stickland1101/bridge",
		Status: "active",
		Grants: []CapabilitySelfGrant{{
			Entry:    "github",
			Ops:      []string{"fetch", "push"},
			RefAllow: []string{"refs/heads/fix/*"},
			MergeRef: "refs/heads/beta",
		}},
		MergeRefs: []string{"refs/heads/beta"},
	}
}

func hasReason(v GrantBindingVerdict, want string) bool {
	for _, r := range v.Reasons {
		if r == want {
			return true
		}
	}
	return false
}

func TestCheckGrantBindingConsistent(t *testing.T) {
	v := CheckGrantBinding(selfFixture(), GrantBindingWant{
		Repo: "stickland1101/bridge", Workdir: "/work/bridge", FolderID: 74,
		Entry: "github", Op: "push", Ref: "refs/heads/fix/x",
	})
	if !v.Consistent || len(v.Reasons) != 0 {
		t.Fatalf("want consistent, got %+v", v)
	}
	if v.Project != "bridge" || v.FolderID == nil || *v.FolderID != 74 {
		t.Fatalf("project/folder = %q/%v", v.Project, v.FolderID)
	}
	if v.Scope == nil || v.Scope.Entry != "github" {
		t.Fatalf("scope = %+v", v.Scope)
	}
	// Merge ref is covered via merge_ref even though ref_allow excludes it.
	v = CheckGrantBinding(selfFixture(), GrantBindingWant{
		Repo: "stickland1101/bridge", Workdir: "/work/bridge", FolderID: 74,
		Entry: "github", Op: "push", Ref: "refs/heads/beta",
	})
	if !v.Consistent {
		t.Fatalf("merge ref should be covered: %+v", v)
	}
}

func TestCheckGrantBindingRepoMismatch(t *testing.T) {
	// Session sits in /work/bridge but the grant is bound to the okx repo:
	// the classic cross-repo dispatch that used to surface only at push time.
	self := selfFixture()
	self.Repo = "stickland1101/okx"
	v := CheckGrantBinding(self, GrantBindingWant{
		Repo: "stickland1101/bridge", Workdir: "/work/bridge", FolderID: 74,
	})
	if v.Consistent || !hasReason(v, ReasonRepoMismatch) {
		t.Fatalf("want repo_mismatch, got %+v", v)
	}
}

func TestCheckGrantBindingRepoNormalization(t *testing.T) {
	// Repo comparison must normalize both sides (normalizeCapabilityRepo):
	// a grant bound as owner/name.git, or in different case, is the same
	// GitHub repo as owner/name and must not read as repo_mismatch.
	for _, tc := range []struct{ self, want string }{
		{"stickland1101/bridge.git", "stickland1101/bridge"},
		{"stickland1101/bridge", "stickland1101/bridge.git"},
		{"Stickland1101/Bridge", "stickland1101/bridge"},
		{"stickland1101/bridge", "Stickland1101/Bridge"},
		{"Stickland1101/Bridge.git", "stickland1101/bridge"},
	} {
		self := selfFixture()
		self.Repo = tc.self
		v := CheckGrantBinding(self, GrantBindingWant{
			Repo: tc.want, Workdir: "/work/bridge", FolderID: 74,
		})
		if !v.Consistent || hasReason(v, ReasonRepoMismatch) {
			t.Fatalf("self=%q want=%q: want consistent, got %+v", tc.self, tc.want, v)
		}
	}
	// Normalization must not blanket-pass a genuinely different repo.
	self := selfFixture()
	self.Repo = "stickland1101/bridge.git"
	v := CheckGrantBinding(self, GrantBindingWant{
		Repo: "stickland1101/okx", Workdir: "/work/bridge", FolderID: 74,
	})
	if v.Consistent || !hasReason(v, ReasonRepoMismatch) {
		t.Fatalf("bridge.git vs okx: want repo_mismatch, got %+v", v)
	}
}

func TestCheckGrantBindingFolderMismatch(t *testing.T) {
	v := CheckGrantBinding(selfFixture(), GrantBindingWant{
		Repo: "stickland1101/bridge", Workdir: "/work/bridge", FolderID: 62,
	})
	if v.Consistent || !hasReason(v, ReasonFolderMismatch) {
		t.Fatalf("want folder_mismatch, got %+v", v)
	}
	if v.FolderID == nil || *v.FolderID != 74 {
		t.Fatalf("verdict folder must report mapped 74, got %v", v.FolderID)
	}
}

func TestCheckGrantBindingUnknownWorkdir(t *testing.T) {
	for _, wd := range []string{"/work/nope", "", "/tmp"} {
		v := CheckGrantBinding(selfFixture(), GrantBindingWant{
			Repo: "stickland1101/bridge", Workdir: wd, FolderID: 74,
		})
		if v.Consistent || !hasReason(v, ReasonUnknownWorkdir) {
			t.Fatalf("workdir %q: want unknown_workdir, got %+v", wd, v)
		}
		if v.FolderID != nil || v.Project != "" {
			t.Fatalf("workdir %q: unknown must not be zero-filled: %+v", wd, v)
		}
	}
}

func TestCheckGrantBindingUnboundKindStatus(t *testing.T) {
	for _, repo := range []string{"", "*", "stickland1101/*"} {
		self := selfFixture()
		self.Repo = repo
		v := CheckGrantBinding(self, GrantBindingWant{
			Repo: "stickland1101/bridge", Workdir: "/work/bridge", FolderID: 74,
		})
		if v.Consistent || !hasReason(v, ReasonRepoUnboundOrWildcard) {
			t.Fatalf("repo %q: want repo_unbound_or_wildcard, got %+v", repo, v)
		}
	}
	self := selfFixture()
	self.Kind = "ai"
	v := CheckGrantBinding(self, GrantBindingWant{Repo: self.Repo, Workdir: "/work/bridge"})
	if !hasReason(v, ReasonKindNotGit) || v.Consistent {
		t.Fatalf("kind: %+v", v)
	}
	self = selfFixture()
	self.Status = "revoked"
	v = CheckGrantBinding(self, GrantBindingWant{Repo: self.Repo, Workdir: "/work/bridge"})
	if !hasReason(v, ReasonStatusNotActive) || v.Consistent {
		t.Fatalf("status: %+v", v)
	}
}

func TestCheckGrantBindingGrantCoverageStages(t *testing.T) {
	base := GrantBindingWant{Repo: "stickland1101/bridge", Workdir: "/work/bridge", FolderID: 74}
	w := base
	w.Entry = "gitlab"
	if v := CheckGrantBinding(selfFixture(), w); !hasReason(v, ReasonNoGrantForEntry) || hasReason(v, ReasonNoGrantForOp) {
		t.Fatalf("entry stage: %+v", v)
	}
	w = base
	w.Entry, w.Op = "github", "merge"
	if v := CheckGrantBinding(selfFixture(), w); !hasReason(v, ReasonNoGrantForOp) {
		t.Fatalf("op stage: %+v", v)
	}
	w = base
	w.Entry, w.Op, w.Ref = "github", "push", "refs/heads/main"
	if v := CheckGrantBinding(selfFixture(), w); !hasReason(v, ReasonNoGrantForRef) {
		t.Fatalf("ref stage: %+v", v)
	}
	// ref_deny vetoes an otherwise allowed ref.
	self := selfFixture()
	self.Grants[0].RefDeny = []string{"refs/heads/fix/secret"}
	w = base
	w.Entry, w.Op, w.Ref = "github", "push", "refs/heads/fix/secret"
	if v := CheckGrantBinding(self, w); !hasReason(v, ReasonNoGrantForRef) {
		t.Fatalf("ref_deny veto: %+v", v)
	}
}

func TestGrantBindingVerdictJSONNoToken(t *testing.T) {
	v := CheckGrantBinding(selfFixture(), GrantBindingWant{
		Repo: "stickland1101/bridge", Workdir: "/work/bridge", FolderID: 74,
		Entry: "github", Op: "push", Ref: "refs/heads/fix/x",
	})
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(raw)), "token") {
		t.Fatalf("verdict JSON leaks token field: %s", raw)
	}
	// Reasons serializes as [] (never null) when consistent.
	if !strings.Contains(string(raw), `"reasons":[]`) {
		t.Fatalf("reasons must be []: %s", raw)
	}
}

func TestDoctorGrantBindingCheck(t *testing.T) {
	env := map[string]string{}
	getenv := func(k string) string { return env[k] }
	opts := DoctorOptions{
		SkipBroker: true, Getenv: getenv,
		ExpectRepo: "stickland1101/bridge", ExpectWorkdir: "/work/bridge", ExpectFolderID: 74,
		SelfFetch: func() (CapabilitySelf, error) {
			s := selfFixture()
			s.Repo = "stickland1101/okx"
			return s, nil
		},
	}
	rep := Doctor(opts)
	var found *DoctorCheck
	for i := range rep.Checks {
		if rep.Checks[i].Name == "grant-binding" {
			found = &rep.Checks[i]
		}
	}
	if found == nil || found.OK || !found.Fatal {
		t.Fatalf("grant-binding check = %+v (checks %+v)", found, rep.Checks)
	}
	if !strings.Contains(found.Detail, ReasonRepoMismatch) {
		t.Fatalf("detail must name reason: %q", found.Detail)
	}
	if rep.OK {
		t.Fatalf("fatal grant-binding failure must fail report")
	}

	// No expectations => no check (back-compat for existing doctor callers).
	rep = Doctor(DoctorOptions{SkipBroker: true, Getenv: getenv})
	for _, c := range rep.Checks {
		if c.Name == "grant-binding" {
			t.Fatalf("unexpected grant-binding check without expectations")
		}
	}
}
