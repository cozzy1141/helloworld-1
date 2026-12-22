package trunkdocs

import (
	"math"
	"regexp"
	"strings"
)

// secretPatterns are named detectors. A finding is reported as name@line and
// never includes the matched value: the gate output is safe to paste in a
// report or a lane notification.
type secretPattern struct {
	name string
	re   *regexp.Regexp
}

var secretPatterns = []secretPattern{
	{"pem-private-key", regexp.MustCompile(`-----BEGIN (RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----`)},
	{"aws-access-key", regexp.MustCompile(`\b(AKIA|ASIA|AIDA|AROA)[A-Z0-9]{16}\b`)},
	{"github-token", regexp.MustCompile(`\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b`)},
	{"openai-key", regexp.MustCompile(`\bsk-[A-Za-z0-9]{20,}\b`)},
	{"slack-token", regexp.MustCompile(`\bxox[baprs]-[A-Za-z0-9-]{10,}\b`)},
	{"google-api-key", regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}\b`)},
	{"slack-webhook", regexp.MustCompile(`https://hooks\.slack\.com/services/[A-Za-z0-9/+_-]{20,}`)},
	{"jwt", regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`)},
}

var assignRe = regexp.MustCompile(`(?i)\b(api[_-]?key|secret|token|password|passwd|private[_-]?key|credential)\b\s*[:=]\s*["']?([A-Za-z0-9+/=_-]{20,})["']?`)

// ScanSecrets returns name@line findings. The generic assignment detector is
// only used when the value looks random (high entropy) and is not an obvious
// placeholder, to keep prose and examples from producing false rejects.
func ScanSecrets(raw []byte) []string {
	lines := strings.Split(string(raw), "\n")
	var out []string
	seen := map[string]bool{}
	for i, line := range lines {
		n := i + 1
		for _, p := range secretPatterns {
			if p.re.MatchString(line) {
				k := p.name + "@" + itoa(n)
				if !seen[k] {
					seen[k] = true
					out = append(out, k)
				}
			}
		}
		for _, m := range assignRe.FindAllStringSubmatch(line, -1) {
			val := m[2]
			if isPlaceholder(val) || entropy(val) < 3.5 {
				continue
			}
			k := "generic-assignment@" + itoa(n)
			if !seen[k] {
				seen[k] = true
				out = append(out, k)
			}
		}
	}
	return out
}

func isPlaceholder(v string) bool {
	l := strings.ToLower(v)
	for _, p := range []string{"example", "placeholder", "changeme", "your_", "xxxx", "dummy", "redacted", "test"} {
		if strings.Contains(l, p) {
			return true
		}
	}
	return false
}

func entropy(s string) float64 {
	if s == "" {
		return 0
	}
	freq := map[byte]int{}
	for i := 0; i < len(s); i++ {
		freq[s[i]]++
	}
	var e float64
	for _, c := range freq {
		p := float64(c) / float64(len(s))
		e -= p * math.Log2(p)
	}
	return e
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}
