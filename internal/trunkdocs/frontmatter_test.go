package trunkdocs

import (
	"strings"
	"testing"
)

func TestParseFrontmatterSubset(t *testing.T) {
	raw := []byte("---\nkind: adr\nnumber: 7\ntitle: \"Quoted title\"\nstatus: proposed\ncreated: 2026-12-22\nowners: [a, b]\ntags:\n  - docs\n  - gate\n---\nbody\n")
	fm, body, err := ParseFrontmatter(raw)
	if err != nil {
		t.Fatal(err)
	}
	if fm.Kind != KindADR || fm.Number != 7 || fm.Title != "Quoted title" || fm.Status != "proposed" {
		t.Fatalf("parsed = %+v", fm)
	}
	if len(fm.Owners) != 2 || fm.Owners[1] != "b" || len(fm.Tags) != 2 || fm.Tags[0] != "docs" {
		t.Fatalf("lists = owners:%v tags:%v", fm.Owners, fm.Tags)
	}
	if string(body) != "body\n" {
		t.Fatalf("body = %q", body)
	}
}

func TestParseFrontmatterFailClosed(t *testing.T) {
	for _, raw := range []string{
		"# no frontmatter\n",
		"---\nkind: adr\n",
		"---\nnumber: nope\n---\n",
		"---\n- orphan\n---\n",
		"---\nunknown: [a]\n---\n",
	} {
		if _, _, err := ParseFrontmatter([]byte(raw)); err == nil {
			t.Errorf("expected error for %q", raw)
		}
	}
}

func TestValidateDocSchema(t *testing.T) {
	base := Frontmatter{Kind: KindADR, Number: 2, Title: "T", Status: "accepted", Created: "2026-12-22"}
	if err := ValidateDoc("docs/adr/0002-t.md", base); err != nil {
		t.Fatalf("valid adr: %v", err)
	}
	cases := []struct {
		name string
		path string
		fm   Frontmatter
		want string
	}{
		{"kind mismatch", "docs/adr/0002-t.md", func() Frontmatter { f := base; f.Kind = KindRFC; return f }(), "kind"},
		{"filename number mismatch", "docs/adr/0003-t.md", base, "filename number"},
		{"bad status", "docs/adr/0002-t.md", func() Frontmatter { f := base; f.Status = "done"; return f }(), "status"},
		{"missing title", "docs/adr/0002-t.md", func() Frontmatter { f := base; f.Title = ""; return f }(), "title"},
		{"bad date", "docs/adr/0002-t.md", func() Frontmatter { f := base; f.Created = "22/12/2026"; return f }(), "created"},
		{"updated before created", "docs/adr/0002-t.md", func() Frontmatter { f := base; f.Updated = "2026-12-21"; return f }(), "updated"},
		{"investigation bad name", "docs/investigations/not-dated.md", Frontmatter{Kind: KindInvestigation, Title: "T", Status: "active", Created: "2026-12-22"}, "YYYY-MM-DD"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateDoc(tc.path, tc.fm)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want containing %q", err, tc.want)
			}
		})
	}
}
