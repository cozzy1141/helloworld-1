package flakyrigor

// ParseVerdict parses "pass,fail,pass" count3 results.
// rc: 0 stable-pass, 1 flaky/stable-fail, 2 unknown (count<3 or bad token).
func ParseVerdict(s string) (string, int) {
	return "unknown", 2
}
