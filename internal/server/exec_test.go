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

// pi 的配置目录必须与 shim 的同步目标一致；-child-home 只改变 HOME，
// 不能把 pi 的配置目录带到 /work/.home（2026-11-22 的 auth_required 事故）。
func TestBuildEnvHomePinsPiConfigDir(t *testing.T) {
	t.Setenv("BRIDGE_REMOTE_AGENT_DIR", "")
	joined := strings.Join(buildEnvHome("/work/.home", nil), "\n")
	if !strings.Contains(joined, "HOME=/work/.home") {
		t.Fatalf("HOME 未生效: %s", joined)
	}
	if !strings.Contains(joined, "PI_CODING_AGENT_DIR=/tmp/.pi/agent") {
		t.Fatalf("pi 配置目录未固定到 /tmp/.pi/agent: %s", joined)
	}
	if !strings.Contains(joined, "PI_CODING_AGENT_SESSION_DIR=/tmp/.pi/agent/sessions") {
		t.Fatalf("pi sessions 目录未固定: %s", joined)
	}
}

func TestBuildEnvPiDirOverride(t *testing.T) {
	t.Setenv("BRIDGE_REMOTE_AGENT_DIR", "/data/pi/agent")
	joined := strings.Join(buildEnvHome("/work/.home", nil), "\n")
	if !strings.Contains(joined, "PI_CODING_AGENT_DIR=/data/pi/agent") {
		t.Fatalf("BRIDGE_REMOTE_AGENT_DIR 未生效: %s", joined)
	}
	if !strings.Contains(joined, "PI_CODING_AGENT_SESSION_DIR=/data/pi/agent/sessions") {
		t.Fatalf("sessions 目录未跟随覆盖值: %s", joined)
	}
}

func TestBuildEnvExtraOverridesPiDir(t *testing.T) {
	t.Setenv("BRIDGE_REMOTE_AGENT_DIR", "")
	joined := strings.Join(buildEnvHome("/tmp", map[string]string{"PI_CODING_AGENT_DIR": "/custom/pi"}), "\n")
	if !strings.Contains(joined, "PI_CODING_AGENT_DIR=/custom/pi") {
		t.Fatalf("extra 未覆盖 pi 配置目录: %s", joined)
	}
	if strings.Contains(joined, "PI_CODING_AGENT_DIR=/tmp/.pi/agent") {
		t.Fatalf("默认值不应与覆盖值同时存在: %s", joined)
	}
}
