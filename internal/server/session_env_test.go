package server

import (
	"strings"
	"testing"
)

func TestSanitizeSessionEnv(t *testing.T) {
	env := sanitizeSessionEnv(map[string]string{
		"GOOD":      "value",
		"BAD-NAME":  "x",
		"WITH=V":    "x",
		"":          "x",
		"BAD_VALUE": "a\x00b",
	})
	if len(env) != 1 || env["GOOD"] != "value" {
		t.Fatalf("sanitized env = %+v", env)
	}
	big := sanitizeSessionEnv(map[string]string{"BIG": strings.Repeat("x", 40<<10)})
	if len(big) != 0 {
		t.Fatalf("oversized env should be dropped: %d", len(big))
	}
}
