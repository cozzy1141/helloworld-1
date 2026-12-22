package trunkdocs

import "testing"

func TestCheckLinks(t *testing.T) {
	tree := Tree{}
	tree.Add("docs/adr/target.md", false)
	tree.Add("docs/adr/sub", true)
	body := []byte("" +
		"[ok](target.md)\n" +
		"[anchor](target.md#section)\n" +
		"[dir](sub/)\n" +
		"[external](https://example.com/x)\n" +
		"[mail](mailto:a@b.c)\n" +
		"```\n[fenced](missing.md)\n```\n" +
		"`[inline](missing2.md)`\n")
	if probs := CheckLinks("docs/adr/0001-x.md", body, tree); len(probs) != 0 {
		t.Fatalf("unexpected problems: %v", probs)
	}
}

func TestCheckLinksReportsBrokenAndEscape(t *testing.T) {
	tree := Tree{}
	body := []byte("[broken](missing.md)\n[escape](../../etc/passwd)\n")
	probs := CheckLinks("docs/adr/0001-x.md", body, tree)
	if len(probs) != 2 {
		t.Fatalf("problems = %v", probs)
	}
	if probs[0] == "" || probs[1] == "" {
		t.Fatalf("empty problem detail")
	}
}

func TestCheckLinksFailsClosedWithoutTree(t *testing.T) {
	if probs := CheckLinks("docs/adr/0001-x.md", []byte("[x](y.md)\n"), nil); len(probs) != 1 {
		t.Fatalf("nil tree must not pass a relative link: %v", probs)
	}
}
