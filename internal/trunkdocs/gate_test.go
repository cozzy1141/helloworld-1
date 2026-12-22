package trunkdocs

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

func adrDoc(number int, title, status string) []byte {
	return []byte("---\nkind: adr\nnumber: " + itoa(number) + "\ntitle: " + title +
		"\nstatus: " + status + "\ncreated: 2026-12-22\n---\n\n# " + title + "\n\nBody.\n")
}

func investigationDoc(title string) []byte {
	return []byte("---\nkind: investigation\ntitle: " + title +
		"\nstatus: active\ncreated: 2026-12-22\n---\n\n# " + title + "\n\nBody.\n")
}

func cleanTree(paths ...string) Tree {
	t := Tree{}
	for _, p := range paths {
		t.Add(p, false)
	}
	return t
}

// TestGateFixtures pins the failure matrix from the task: an outside path
// downgrades, deletes/secrets/collisions/index edits reject, and a lane's
// self-report can never flip a verdict.
func TestGateFixtures(t *testing.T) {
	adrA := "docs/adr/0001-a.md"
	adrB := "docs/adr/0002-b.md"
	adrCollide := "docs/adr/0001-c.md"
	inv := "docs/investigations/2026-12-22-x.md"
	big := bytes.Repeat([]byte("a"), int(DefaultLimits().MaxMarkdownBytes)+1)

	cases := []struct {
		name string
		in   Input
		want Verdict
	}{
		{
			name: "clean docs only is light",
			in: Input{
				Changes: []Change{{Status: 'A', Path: adrA}},
				Files:   map[string][]byte{adrA: adrDoc(1, "A", "accepted")},
				Tree:    cleanTree(adrA),
			},
			want: VerdictLight,
		},
		{
			name: "outside path in the same branch downgrades whole branch",
			in: Input{
				Changes: []Change{{Status: 'A', Path: adrA}, {Status: 'M', Path: "internal/x.go"}},
				Files:   map[string][]byte{adrA: adrDoc(1, "A", "accepted")},
				Tree:    cleanTree(adrA),
			},
			want: VerdictDowngrade,
		},
		{
			name: "delete rejects",
			in: Input{
				Changes: []Change{{Status: 'D', Path: adrA}},
				Files:   map[string][]byte{},
				Tree:    cleanTree(),
			},
			want: VerdictReject,
		},
		{
			name: "rename rejects",
			in: Input{
				Changes: []Change{{Status: 'R', Path: adrB, OldPath: adrA}},
				Files:   map[string][]byte{adrB: adrDoc(2, "B", "accepted")},
				Tree:    cleanTree(adrB),
			},
			want: VerdictReject,
		},
		{
			name: "secret sample rejects",
			in: Input{
				Changes: []Change{{Status: 'M', Path: inv}},
				Files:   map[string][]byte{inv: []byte(string(investigationDoc("secret")) + "\nkey = AKIAABCDEFGHIJKLMNOP\n")},
				Tree:    cleanTree(inv),
			},
			want: VerdictReject,
		},
		{
			name: "number collision rejects",
			in: Input{
				Changes: []Change{{Status: 'A', Path: adrA}, {Status: 'A', Path: adrCollide}},
				Files: map[string][]byte{
					adrA:       adrDoc(1, "A", "accepted"),
					adrCollide: adrDoc(1, "C", "accepted"),
				},
				Tree: cleanTree(adrA, adrCollide),
			},
			want: VerdictReject,
		},
		{
			name: "number collision with existing tree doc rejects",
			in: Input{
				Changes: []Change{{Status: 'A', Path: "docs/adr/0001-new.md"}},
				Files:   map[string][]byte{"docs/adr/0001-new.md": adrDoc(1, "New", "accepted")},
				Tree:    cleanTree("docs/adr/0001-old.md", "docs/adr/0001-new.md"),
			},
			want: VerdictReject,
		},
		{
			name: "different existing number stays light",
			in: Input{
				Changes: []Change{{Status: 'A', Path: adrB}},
				Files:   map[string][]byte{adrB: adrDoc(2, "B", "accepted")},
				Tree:    cleanTree(adrA, adrB),
			},
			want: VerdictLight,
		},
		{
			name: "lane edits index file rejects",
			in: Input{
				Changes: []Change{{Status: 'M', Path: "docs/adr/INDEX.md"}},
				Files:   map[string][]byte{"docs/adr/INDEX.md": []byte("hand edit\n")},
				Tree:    cleanTree("docs/adr/INDEX.md"),
			},
			want: VerdictReject,
		},
		{
			name: "broken in-repo link rejects",
			in: Input{
				Changes: []Change{{Status: 'M', Path: inv}},
				Files:   map[string][]byte{inv: []byte(string(investigationDoc("links")) + "\n[gone](missing.md)\n")},
				Tree:    cleanTree(inv),
			},
			want: VerdictReject,
		},
		{
			name: "missing frontmatter rejects",
			in: Input{
				Changes: []Change{{Status: 'A', Path: inv}},
				Files:   map[string][]byte{inv: []byte("# no frontmatter\n")},
				Tree:    cleanTree(inv),
			},
			want: VerdictReject,
		},
		{
			name: "binary sniff rejects",
			in: Input{
				Changes: []Change{{Status: 'A', Path: inv}},
				Files:   map[string][]byte{inv: append(investigationDoc("bin"), 0, 1, 2)},
				Tree:    cleanTree(inv),
			},
			want: VerdictReject,
		},
		{
			name: "oversize rejects",
			in: Input{
				Changes: []Change{{Status: 'A', Path: inv}},
				Files:   map[string][]byte{inv: big},
				Tree:    cleanTree(inv),
			},
			want: VerdictReject,
		},
		{
			name: "branch age over 24h downgrades",
			in: Input{
				Changes:   []Change{{Status: 'A', Path: adrA}},
				Files:     map[string][]byte{adrA: adrDoc(1, "A", "accepted")},
				Tree:      cleanTree(adrA),
				BranchAge: 25 * time.Hour,
			},
			want: VerdictDowngrade,
		},
		{
			name: "unsupported attachment downgrades",
			in: Input{
				Changes: []Change{{Status: 'A', Path: "docs/adr/tool.exe"}},
				Files:   map[string][]byte{"docs/adr/tool.exe": []byte("MZ")},
				Tree:    cleanTree("docs/adr/tool.exe"),
			},
			want: VerdictDowngrade,
		},
		{
			name: "small png attachment is light",
			in: Input{
				Changes: []Change{{Status: 'A', Path: "docs/adr/diagram.png"}},
				Files:   map[string][]byte{"docs/adr/diagram.png": []byte("\x89PNG\r\n\x1a\nrest")},
				Tree:    cleanTree("docs/adr/diagram.png"),
			},
			want: VerdictLight,
		},
		{
			name: "bad png magic rejects",
			in: Input{
				Changes: []Change{{Status: 'A', Path: "docs/adr/diagram.png"}},
				Files:   map[string][]byte{"docs/adr/diagram.png": []byte("not a png")},
				Tree:    cleanTree("docs/adr/diagram.png"),
			},
			want: VerdictReject,
		},
		{
			name: "lane self report cannot rescue outside path",
			in: Input{
				Changes:   []Change{{Status: 'A', Path: "internal/x.go"}},
				Files:     map[string][]byte{"internal/x.go": []byte("package x\n")},
				Tree:      cleanTree("internal/x.go"),
				LaneClaim: "docs-light",
			},
			want: VerdictDowngrade,
		},
		{
			name: "lane self report is recorded but ignored on clean diff",
			in: Input{
				Changes:   []Change{{Status: 'A', Path: adrA}},
				Files:     map[string][]byte{adrA: adrDoc(1, "A", "accepted")},
				Tree:      cleanTree(adrA),
				LaneClaim: "definitely-not-docs",
			},
			want: VerdictLight,
		},
		{
			name: "kind mismatch rejects",
			in: Input{
				Changes: []Change{{Status: 'A', Path: adrA}},
				Files:   map[string][]byte{adrA: investigationDoc("wrong kind")},
				Tree:    cleanTree(adrA),
			},
			want: VerdictReject,
		},
		{
			name: "empty diff rejects",
			in:   Input{},
			want: VerdictReject,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := Evaluate(tc.in)
			if got.Verdict != tc.want {
				t.Fatalf("verdict = %s, want %s (reasons=%v checks=%+v)", got.Verdict, tc.want, got.Reasons, got.Checks)
			}
			if !got.Machine {
				t.Fatalf("decision must be machine-owned")
			}
			if tc.in.LaneClaim != "" && len(got.IgnoredClaims) == 0 {
				t.Fatalf("lane claim was not recorded as ignored")
			}
		})
	}
}

func TestGateCleanDocHasAllChecks(t *testing.T) {
	p := "docs/adr/0001-a.md"
	d := Evaluate(Input{
		Changes: []Change{{Status: 'A', Path: p}},
		Files:   map[string][]byte{p: adrDoc(1, "A", "accepted")},
		Tree:    cleanTree(p),
	})
	if !d.Pass() {
		t.Fatalf("want pass: %+v", d)
	}
	want := []string{"paths", "no-delete-rename", "frontmatter-schema", "in-repo-links", "size", "binary-sniff", "secret-scan", "branch-age<=24h", "index-ownership"}
	for _, name := range want {
		found := false
		for _, c := range d.Checks {
			if c.Name == name {
				found = true
				if !c.OK {
					t.Errorf("check %s not ok: %s", name, c.Detail)
				}
			}
		}
		if !found {
			t.Errorf("missing check %q", name)
		}
	}
}

func TestGateSecretDetailDoesNotEchoValue(t *testing.T) {
	const fake = "AKIAABCDEFGHIJKLMNOP"
	p := "docs/investigations/2026-12-22-s.md"
	d := Evaluate(Input{
		Changes: []Change{{Status: 'A', Path: p}},
		Files:   map[string][]byte{p: []byte(string(investigationDoc("s")) + "\n" + fake + "\n")},
		Tree:    cleanTree(p),
	})
	if d.Verdict != VerdictReject {
		t.Fatalf("want reject: %+v", d)
	}
	for _, c := range d.Checks {
		if strings.Contains(c.Detail, fake) {
			t.Fatalf("check detail leaked the secret value: %s", c.Detail)
		}
	}
	for _, r := range d.Reasons {
		if strings.Contains(r, fake) {
			t.Fatalf("reason leaked the secret value: %s", r)
		}
	}
}
