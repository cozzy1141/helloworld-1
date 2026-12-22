package trunkdocs

import (
	"fmt"
	"path"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

// Verdict is the only output of the light gate. A lane cannot influence it.
type Verdict string

const (
	// VerdictLight means every changed path is a docs path and every check
	// passed: the branch may take the docs fast channel.
	VerdictLight Verdict = "docs-light"
	// VerdictDowngrade means the whole branch must go through the normal
	// queue: a path is outside the whitelist or the branch is too old. No
	// partial fast-channel merge is allowed.
	VerdictDowngrade Verdict = "downgrade"
	// VerdictReject means the docs payload itself failed a hard check.
	VerdictReject Verdict = "reject"
)

// Change is one merge-base diff entry. Status is git's name-status letter;
// OldPath is set for renames/copies.
type Change struct {
	Status  byte
	Path    string
	OldPath string
}

// Limits are the content bounds. Zero values select DefaultLimits.
type Limits struct {
	MaxMarkdownBytes   int64
	MaxAttachmentBytes int64
	MaxTotalBytes      int64
	MaxBranchAge       time.Duration
}

// DefaultLimits are intentionally generous for prose but small enough that the
// channel can never become a binary/file-exfiltration path.
func DefaultLimits() Limits {
	return Limits{
		MaxMarkdownBytes:   256 << 10,
		MaxAttachmentBytes: 256 << 10,
		MaxTotalBytes:      2 << 20,
		MaxBranchAge:       24 * time.Hour,
	}
}

func (l Limits) withDefaults() Limits {
	d := DefaultLimits()
	if l.MaxMarkdownBytes <= 0 {
		l.MaxMarkdownBytes = d.MaxMarkdownBytes
	}
	if l.MaxAttachmentBytes <= 0 {
		l.MaxAttachmentBytes = d.MaxAttachmentBytes
	}
	if l.MaxTotalBytes <= 0 {
		l.MaxTotalBytes = d.MaxTotalBytes
	}
	if l.MaxBranchAge <= 0 {
		l.MaxBranchAge = d.MaxBranchAge
	}
	return l
}

// Input is the machine evidence the gate judges. LaneClaim/LaneTaskClass are
// recorded but never consulted: they exist only so a report can prove the
// self-report was ignored.
type Input struct {
	Changes       []Change
	Files         map[string][]byte // post-image contents for added/modified paths
	Tree          Tree              // post-image path set for in-repo link checks
	BranchAge     time.Duration
	LaneClaim     string
	LaneTaskClass string
	Limits        Limits
}

// CheckResult is one named check with an aggregate outcome. Detail never
// contains document content or a secret value.
type CheckResult struct {
	Name   string `json:"name"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail,omitempty"`
}

// Decision is the auditable gate result.
type Decision struct {
	Verdict       Verdict       `json:"verdict"`
	Machine       bool          `json:"machine"`
	Reasons       []string      `json:"reasons,omitempty"`
	Checks        []CheckResult `json:"checks"`
	Files         []string      `json:"files,omitempty"`
	IgnoredClaims []string      `json:"ignored_claims,omitempty"`
}

// Pass reports whether the docs fast channel may be used.
func (d Decision) Pass() bool { return d.Verdict == VerdictLight }

var attachmentKinds = map[string]string{
	".txt": "text", ".json": "text", ".yaml": "text", ".yml": "text",
	".csv": "text", ".tsv": "text",
	".png": "png", ".jpg": "image", ".jpeg": "image", ".svg": "svg",
}

// Evaluate runs the light gate on a merge-base diff. Precedence is explicit:
// a hard content failure rejects; otherwise an out-of-whitelist path or an old
// branch downgrades; only a clean docs-only diff is docs-light.
func Evaluate(in Input) Decision {
	lim := in.Limits.withDefaults()
	d := Decision{Verdict: VerdictLight, Machine: true}
	addReason := func(format string, args ...any) { d.Reasons = append(d.Reasons, fmt.Sprintf(format, args...)) }
	reject := false
	downgrade := false
	pathsOK := true

	if len(in.Changes) == 0 {
		reject = true
		addReason("empty-diff: no changes to judge")
	}
	if in.LaneClaim != "" {
		d.IgnoredClaims = append(d.IgnoredClaims, "lane_claim="+in.LaneClaim)
	}
	if in.LaneTaskClass != "" {
		d.IgnoredClaims = append(d.IgnoredClaims, "lane_task_class="+in.LaneTaskClass)
	}

	var total int64
	numbers := map[string]string{}
	changed := make(map[string]bool, len(in.Changes))
	for _, ch := range in.Changes {
		changed[path.Clean(strings.TrimPrefix(ch.Path, "./"))] = true
	}
	fmOK, linksOK, sizeOK, binaryOK, secretOK, noDeleteOK, indexOK := true, true, true, true, true, true, true
	fmDetail, linkDetail, sizeDetail, binDetail, secDetail := []string{}, []string{}, []string{}, []string{}, []string{}
	seenPaths := map[string]bool{}

	for _, ch := range in.Changes {
		p := path.Clean(strings.TrimPrefix(ch.Path, "./"))
		if !safeRelPath(p) {
			reject = true
			addReason("invalid-path: %q", ch.Path)
			continue
		}
		if seenPaths[p] {
			reject = true
			addReason("duplicate-change: %s", p)
			continue
		}
		seenPaths[p] = true
		d.Files = append(d.Files, p)

		switch ch.Status {
		case 'A', 'M':
		default:
			noDeleteOK = false
			reject = true
			addReason("delete-or-rename: %s status=%c", p, ch.Status)
			continue
		}
		if _, ok := KindForPath(p); !ok {
			pathsOK = false
			downgrade = true
			addReason("outside-whitelist: %s", p)
			continue
		}
		if path.Base(p) == IndexFile {
			indexOK = false
			reject = true
			addReason("index-file-is-indexer-owned: %s", p)
			continue
		}
		content, ok := in.Files[p]
		if !ok {
			reject = true
			addReason("content-unavailable: %s", p)
			continue
		}
		total += int64(len(content))

		base := path.Base(p)
		ext := strings.ToLower(path.Ext(p))
		if ext == ".md" {
			if int64(len(content)) > lim.MaxMarkdownBytes {
				sizeOK = false
				reject = true
				sizeDetail = append(sizeDetail, fmt.Sprintf("%s:%d>%d", p, len(content), lim.MaxMarkdownBytes))
				continue
			}
			if isBinary(content) {
				binaryOK = false
				reject = true
				binDetail = append(binDetail, p)
				continue
			}
			if findings := ScanSecrets(content); len(findings) > 0 {
				secretOK = false
				reject = true
				secDetail = append(secDetail, p+"["+strings.Join(findings, ",")+"]")
			}
			if base == ReadmeFile {
				if probs := CheckLinks(p, content, in.Tree); len(probs) > 0 {
					linksOK = false
					reject = true
					linkDetail = append(linkDetail, probs...)
				}
				continue
			}
			fm, body, err := ParseFrontmatter(content)
			if err != nil {
				fmOK = false
				reject = true
				fmDetail = append(fmDetail, p+": "+err.Error())
				continue
			}
			if err := ValidateDoc(p, fm); err != nil {
				fmOK = false
				reject = true
				fmDetail = append(fmDetail, err.Error())
				continue
			}
			if fm.Kind == KindADR || fm.Kind == KindRFC {
				key := string(fm.Kind) + ":" + fmt.Sprint(fm.Number)
				if prev, dup := numbers[key]; dup && prev != p {
					reject = true
					fmOK = false
					addReason("number-collision: %s and %s both use %s", prev, p, key)
				}
				if owner := existingNumberOwner(p, fm.Number, in.Tree, changed); owner != "" {
					reject = true
					fmOK = false
					addReason("number-collision-with-existing: %s uses %s already owned by %s", p, key, owner)
				}
				numbers[key] = p
			}
			if probs := CheckLinks(p, body, in.Tree); len(probs) > 0 {
				linksOK = false
				reject = true
				linkDetail = append(linkDetail, probs...)
			}
			continue
		}

		kind, allowed := attachmentKinds[ext]
		if !allowed {
			pathsOK = false
			downgrade = true
			addReason("unsupported-attachment: %s", p)
			continue
		}
		if int64(len(content)) > lim.MaxAttachmentBytes {
			sizeOK = false
			reject = true
			sizeDetail = append(sizeDetail, fmt.Sprintf("%s:%d>%d", p, len(content), lim.MaxAttachmentBytes))
			continue
		}
		switch kind {
		case "text":
			if isBinary(content) {
				binaryOK = false
				reject = true
				binDetail = append(binDetail, p)
				continue
			}
			if findings := ScanSecrets(content); len(findings) > 0 {
				secretOK = false
				reject = true
				secDetail = append(secDetail, p+"["+strings.Join(findings, ",")+"]")
			}
		case "png":
			if !hasPrefix(content, []byte("\x89PNG\r\n\x1a\n")) {
				binaryOK = false
				reject = true
				binDetail = append(binDetail, p+"[bad-png-magic]")
			}
		case "image":
			if !hasPrefix(content, []byte{0xff, 0xd8, 0xff}) {
				binaryOK = false
				reject = true
				binDetail = append(binDetail, p+"[bad-jpeg-magic]")
			}
		case "svg":
			if isBinary(content) || !strings.Contains(strings.ToLower(string(content)), "<svg") {
				binaryOK = false
				reject = true
				binDetail = append(binDetail, p+"[bad-svg]")
			} else if findings := ScanSecrets(content); len(findings) > 0 {
				secretOK = false
				reject = true
				secDetail = append(secDetail, p+"["+strings.Join(findings, ",")+"]")
			}
		}
	}

	sizeOK = sizeOK && total <= lim.MaxTotalBytes
	if total > lim.MaxTotalBytes {
		reject = true
		sizeDetail = append(sizeDetail, fmt.Sprintf("total:%d>%d", total, lim.MaxTotalBytes))
	}
	ageOK := in.BranchAge <= lim.MaxBranchAge
	if !ageOK {
		downgrade = true
		addReason("branch-age: %s > %s", in.BranchAge, lim.MaxBranchAge)
	}

	d.Checks = []CheckResult{
		{Name: "paths", OK: pathsOK, Detail: summarize(d.Reasons, "outside-whitelist") + summarize(d.Reasons, "unsupported-attachment")},
		{Name: "no-delete-rename", OK: noDeleteOK},
		{Name: "frontmatter-schema", OK: fmOK, Detail: strings.Join(fmDetail, "; ")},
		{Name: "in-repo-links", OK: linksOK, Detail: strings.Join(linkDetail, "; ")},
		{Name: "size", OK: sizeOK, Detail: strings.Join(sizeDetail, "; ")},
		{Name: "binary-sniff", OK: binaryOK, Detail: strings.Join(binDetail, "; ")},
		{Name: "secret-scan", OK: secretOK, Detail: strings.Join(secDetail, "; ")},
		{Name: "branch-age<=24h", OK: ageOK, Detail: in.BranchAge.String()},
		{Name: "index-ownership", OK: indexOK},
	}

	sort.Strings(d.Reasons)
	switch {
	case reject:
		d.Verdict = VerdictReject
	case downgrade:
		d.Verdict = VerdictDowngrade
	default:
		d.Verdict = VerdictLight
	}
	return d
}

// existingNumberOwner finds an unchanged ADR/RFC in the post-image tree that
// already uses number for the same kind directory. Changed paths are skipped:
// collisions among them are reported by the numbers map, and a renamed or
// modified doc must not collide with itself.
func existingNumberOwner(p string, number int, tree Tree, changed map[string]bool) string {
	if tree == nil {
		return ""
	}
	dir := path.Dir(p)
	prefix := fmt.Sprintf("%04d-", number)
	for q := range tree {
		if q == p || changed[q] || strings.HasSuffix(q, "/") || path.Dir(q) != dir {
			continue
		}
		if strings.HasPrefix(path.Base(q), prefix) && strings.HasSuffix(q, ".md") {
			return q
		}
	}
	return ""
}

func summarize(reasons []string, prefix string) string {
	var out []string
	for _, r := range reasons {
		if strings.HasPrefix(r, prefix) {
			out = append(out, r)
		}
	}
	return strings.Join(out, "; ")
}

func safeRelPath(p string) bool {
	if p == "" || p == "." || strings.HasPrefix(p, "/") || strings.Contains(p, "\\") {
		return false
	}
	if p == ".." || strings.HasPrefix(p, "../") || strings.Contains(p, "/../") {
		return false
	}
	return true
}

func isBinary(b []byte) bool {
	if !utf8.Valid(b) {
		return true
	}
	head := b
	if len(head) > 8192 {
		head = head[:8192]
	}
	for _, c := range head {
		if c == 0 {
			return true
		}
	}
	return false
}

func hasPrefix(b, prefix []byte) bool {
	if len(b) < len(prefix) {
		return false
	}
	for i := range prefix {
		if b[i] != prefix[i] {
			return false
		}
	}
	return true
}
