package main

import (
	"context"
	"reflect"
	"testing"

	"github.com/stickland1101/bridge/internal/client"
)

// ACP 路径不走 shim；目录创建失败时必须保留原 envPairs，会话继续。
// harness 会预置 TMPDIR/BRIDGE_SESSION_TMP；本用例断言“目录不可用时不注入”，
// 必须显式清空，否则断言会依赖 runner 环境而不是产品行为。
func TestEnvPairsForSessionTmpFallback(t *testing.T) {
	t.Setenv("BRIDGE_REMOTE_AGENT_DIR", "")
	t.Setenv("BRIDGE_REMOTE_SESSION_DIR", "")
	t.Setenv("BRIDGE_SESSION_TMP", "")
	t.Setenv("TMPDIR", "")
	r := &acpRunner{envPairs: []string{"A=1", "TMPDIR=/tmp"}}
	got := r.envPairsForSessionTmp(context.Background(), nil, client.Health{ChildHome: "/home/c"})
	if !reflect.DeepEqual(got, r.envPairs) {
		t.Fatalf("回退环境 = %#v, want %#v", got, r.envPairs)
	}
}

// serve 已注入 BRIDGE_SESSION_TMP 时直接复用它，不再覆盖回共享 sessions/tmp。
func TestEnvPairsForSessionTmpUsesInjectedDir(t *testing.T) {
	t.Setenv("BRIDGE_SESSION_TMP", "/server/session/tmp")
	r := &acpRunner{envPairs: []string{"A=1", "TMPDIR=/tmp"}}
	got := r.envPairsForSessionTmp(context.Background(), nil, client.Health{ChildHome: "/home/c"})
	want := []string{"A=1", "TMPDIR=/server/session/tmp", "BRIDGE_SESSION_TMP=/server/session/tmp"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("注入环境 = %#v, want %#v", got, want)
	}
}
