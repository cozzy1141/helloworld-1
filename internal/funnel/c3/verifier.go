// Package c3 is the Delivery Kernel true-row verifier (v2 adjudication).
//
// It issues exactly three states — deliverable, blocked, unverified —
// from machine evidence only. A claimant's report never participates:
// ReportClaim is accepted in the input shape and deliberately ignored,
// so a report saying "done" cannot mint a deliverable.
//
// v2 adjudications (K3 three conflicts + K8 corrections, SCENARIOS.md):
//   - A1 full-length sha tags (40hex / sha-40hex) normalize to sha7.
//   - A2 digest pin wins over tag both ways: digest aligned + any tag
//     (wrong/bad/latest) is deliverable with an informational
//     tag_hint_ignored_digest_pin reason; tag mismatch only blocks
//     when no aligned digest identity overrides it. Tag match never
//     rescues digest mismatch.
//   - A3 WARN priority: blocked > warn-unverified > deliverable.
//   - B2 manifest probes bind spelling: canonical {bare sha7,
//     sha-sha7}, any 200 wins, both 404 blocks, single/non-canonical
//     404 and probe errors (401/403/429/5xx) are unverified. A legacy
//     single ManifestStatus 404 has unknown spelling: unverified,
//     never false-blocked.
//
// Deliverable requires: CI run success, canonical manifest 200, and
// manifest digest == deployed digest. Explicit contradictions are
// blocked; missing evidence is unverified (UNKNOWN never filled).
package c3

import (
	_ "embed"
	"regexp"
	"strings"
)

//go:embed schema.sql
var Schema string

type State string

const (
	Deliverable State = "deliverable"
	Blocked     State = "blocked"
	Unverified  State = "unverified"
)

type Input struct {
	HeadSHA        string // full sha the build claims to be
	RunConclusion  string // "success" | "failure" | "cancelled" | "" (unknown)
	ManifestStatus int    // legacy single read; 0 = not read (spelling unknown)
	// ManifestProbes maps probed tag spelling -> HTTP status. When
	// non-empty it supersedes ManifestStatus (B2 dual-spelling).
	ManifestProbes map[string]int
	ManifestDigest string   // sha256:... from registry manifest
	DeployedDigest string   // sha256:... actually running (pin readback)
	ImageTag       string   // tag used to pull; hint only when digest aligned
	ReportClaim    string   // IGNORED by design: reports are not evidence
	Warnings       []string // any WARN present => unverified unless blocked (A3)
}

type Verdict struct {
	State   State    `json:"state"`
	Reasons []string `json:"reasons"`
}

var (
	sha40Re  = regexp.MustCompile(`^[0-9a-f]{40}$`)
	sha7Re   = regexp.MustCompile(`^[0-9a-f]{7}$`)
	digestRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

// NormalizeTag maps an image tag to the bare short sha it denotes.
// Accepted (A1): "<sha7>", legacy "sha-<sha7>", full "<sha40>",
// legacy "sha-<sha40>". Anything else (latest, branch, 8-char)
// returns "".
func NormalizeTag(tag string) string {
	t := strings.TrimPrefix(strings.TrimSpace(tag), "sha-")
	if sha7Re.MatchString(t) || sha40Re.MatchString(t) {
		return t[:7]
	}
	return ""
}

func isProbeError(status int) bool {
	return status == 401 || status == 403 || status == 429 || status >= 500
}

// manifestVerdict classifies manifest evidence into blocked/missing.
func manifestVerdict(in Input) (blocked, missing []string) {
	if len(in.ManifestProbes) > 0 {
		canonical := map[string]bool{}
		if sha40Re.MatchString(in.HeadSHA) {
			canonical[in.HeadSHA[:7]] = true
			canonical["sha-"+in.HeadSHA[:7]] = true
		}
		seenCanonical, notFound, probeErr := 0, 0, false
		for spelling, status := range in.ManifestProbes {
			if !canonical[spelling] {
				continue // non-canonical spelling proves nothing
			}
			seenCanonical++
			switch {
			case status == 200:
				return nil, nil // any canonical 200 wins
			case status == 404:
				notFound++
			default:
				probeErr = true
			}
		}
		switch {
		case seenCanonical == 0:
			return nil, []string{"manifest_noncanonical_spelling_only"}
		case notFound == 2 && !probeErr:
			return []string{"manifest_both_spellings_404"}, nil
		case probeErr:
			return nil, []string{"manifest_probe_error"}
		default:
			return nil, []string{"manifest_single_spelling_404"}
		}
	}
	switch {
	case in.ManifestStatus == 200:
		return nil, nil
	case in.ManifestStatus == 0:
		return nil, []string{"manifest_not_read"}
	case in.ManifestStatus == 404:
		// Spelling unknown: 8-char / sha- prefix 404s are spelling
		// errors, not proof of no build (B2).
		return nil, []string{"manifest_spelling_unknown_single_404"}
	case isProbeError(in.ManifestStatus):
		return nil, []string{"manifest_probe_error"}
	default:
		return []string{"manifest_status_not_200"}, nil
	}
}

// Verify issues the three-state verdict. Blocked (explicit
// contradiction) outranks warn/missing unverified (A3).
func Verify(in Input) Verdict {
	var blocked, missing, info []string

	headOK := sha40Re.MatchString(in.HeadSHA)
	if !headOK {
		missing = append(missing, "head_sha_missing_or_not_sha40")
	}
	switch in.RunConclusion {
	case "success":
	case "failure", "cancelled", "timed_out":
		blocked = append(blocked, "run_"+in.RunConclusion)
	case "":
		missing = append(missing, "run_conclusion_unknown")
	default:
		missing = append(missing, "run_conclusion_unrecognized:"+in.RunConclusion)
	}
	mb, mm := manifestVerdict(in)
	blocked = append(blocked, mb...)
	missing = append(missing, mm...)

	// Digest pin is the identity; tags are only a discovery hint.
	digestAligned := digestRe.MatchString(in.ManifestDigest) &&
		digestRe.MatchString(in.DeployedDigest) &&
		in.ManifestDigest == in.DeployedDigest
	switch {
	case !digestRe.MatchString(in.ManifestDigest):
		missing = append(missing, "manifest_digest_missing")
	case !digestRe.MatchString(in.DeployedDigest):
		missing = append(missing, "deployed_digest_missing")
	case in.ManifestDigest != in.DeployedDigest:
		blocked = append(blocked, "digest_mismatch")
	}
	if headOK {
		n := NormalizeTag(in.ImageTag)
		switch {
		case n == in.HeadSHA[:7]:
		case digestAligned:
			// A2: identity already proven by digest; tag hint ignored.
			// Informational only — not an acceptance WARN.
			info = append(info, "tag_hint_ignored_digest_pin")
		case n == "":
			missing = append(missing, "image_tag_not_sha7")
		default:
			blocked = append(blocked, "image_tag_sha_mismatch")
		}
	}
	var warn []string
	for _, w := range in.Warnings {
		warn = append(warn, "warn_present:"+w)
	}

	switch {
	case len(blocked) > 0:
		return Verdict{Blocked, append(append(append(blocked, missing...), warn...), info...)}
	case len(missing) > 0 || len(warn) > 0:
		return Verdict{Unverified, append(append(missing, warn...), info...)}
	default:
		base := "run_success+manifest_200+digest_aligned+tag_sha7"
		if len(info) > 0 {
			base = "run_success+manifest_200+digest_aligned"
		}
		return Verdict{Deliverable, append([]string{base}, info...)}
	}
}
