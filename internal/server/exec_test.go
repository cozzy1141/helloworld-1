package server

import (
	"strings"
	"testing"
)

func TestBuildEnvExtraOverridesBase(t *testing.T) {
	env := buildEnv(map[string]string{
		"PATH": "/custom/bin:/usr/bin",
		"FOO":  "bar",
	})
	joined := strings.Join(env, "\n")
	// PATH 应被 extra 覆盖：只保留自定义值，不再有默认的最小 PATH。
	if !strings.Contains(joined, "PATH=/custom/bin:/usr/bin") {
		t.Fatalf("extra PATH 未生效: %s", joined)
	}
	if strings.Contains(joined, "PATH=/usr/local/bin:/usr/bin:/bin:") {
		t.Fatalf("base PATH 未被覆盖: %s", joined)
	}
	if !strings.Contains(joined, "FOO=bar") {
		t.Fatalf("extra 变量缺失: %s", joined)
	}
	// base 的其他项仍应保留。
	if !strings.Contains(joined, "HOME=/tmp") {
		t.Fatalf("base HOME 丢失: %s", joined)
	}
}

func TestBuildEnvEmptyExtra(t *testing.T) {
	env := buildEnv(nil)
	joined := strings.Join(env, "\n")
	if !strings.Contains(joined, "PATH=/usr/local/bin:/usr/bin:/bin") {
		t.Fatalf("默认 PATH 丢失: %s", joined)
	}
}
