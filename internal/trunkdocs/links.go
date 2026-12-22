package trunkdocs

import (
	"fmt"
	"path"
	"regexp"
	"strings"
)

// Tree is the post-image path set used to prove links stay inside the repo.
// Dirs are stored with a trailing slash.
type Tree map[string]bool

// Add records a file or directory path.
func (t Tree) Add(p string, isDir bool) {
	p = path.Clean(strings.TrimPrefix(p, "./"))
	if p == "." || p == "" {
		return
	}
	if isDir {
		t[p+"/"] = true
		return
	}
	t[p] = true
}

// Has reports whether p is a known file or directory.
func (t Tree) Has(p string) bool {
	if t == nil {
		return false
	}
	p = path.Clean(strings.TrimPrefix(p, "./"))
	if t[p] {
		return true
	}
	return t[p+"/"]
}

var linkRe = regexp.MustCompile(`(!?)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)`)
var refLinkRe = regexp.MustCompile(`(?m)^\s*\[[^\]]+\]:\s*(\S+)`)

// CheckLinks verifies relative Markdown links against the post-image tree.
// External schemes, anchors and mailto are skipped; code fences and inline
// code are ignored. A nil tree is not a pass: every relative link is reported.
func CheckLinks(docPath string, body []byte, tree Tree) []string {
	lines := strings.Split(string(body), "\n")
	inFence := false
	var problems []string
	check := func(target string, line int) {
		target = strings.TrimSpace(target)
		if target == "" || strings.HasPrefix(target, "#") {
			return
		}
		if i := strings.Index(target, "#"); i >= 0 {
			target = target[:i]
		}
		if target == "" {
			return
		}
		if strings.Contains(target, "://") || strings.HasPrefix(target, "mailto:") {
			return
		}
		base := path.Dir(docPath)
		joined := path.Clean(path.Join(base, target))
		if joined == ".." || strings.HasPrefix(joined, "../") || strings.HasPrefix(joined, "/") {
			problems = append(problems, fmt.Sprintf("link-escapes-repo@%d: %s -> %s", line, docPath, target))
			return
		}
		if !tree.Has(joined) {
			problems = append(problems, fmt.Sprintf("broken-link@%d: %s -> %s", line, docPath, target))
		}
	}
	for i, line := range lines {
		n := i + 1
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		withoutInline := stripInlineCode(line)
		for _, m := range linkRe.FindAllStringSubmatch(withoutInline, -1) {
			check(m[2], n)
		}
		for _, m := range refLinkRe.FindAllStringSubmatch(withoutInline, -1) {
			check(m[1], n)
		}
	}
	return problems
}

func stripInlineCode(s string) string {
	var b strings.Builder
	in := false
	for i := 0; i < len(s); i++ {
		if s[i] == '`' {
			in = !in
			continue
		}
		if !in {
			b.WriteByte(s[i])
		}
	}
	return b.String()
}
