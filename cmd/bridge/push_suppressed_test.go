package main

import "testing"

// TRAFFIC-PUSH-20261224: mode=shadow/off must suppress shim autopush too,
// not only the legacy BRIDGE_PUSH_SHADOW flag.
func TestPushSuppressed(t *testing.T) {
	cases := []struct{ mode, shadow string; want bool }{
		{"shadow", "", true}, {"off", "", true}, {"on", "1", true},
		{"on", "", false}, {"", "", false}, {"incremental", "", false},
	}
	for _, c := range cases {
		t.Setenv("BRIDGE_WORKSPACE_PUSH_MODE", c.mode)
		t.Setenv("BRIDGE_PUSH_SHADOW", c.shadow)
		if got := pushSuppressed(); got != c.want {
			t.Fatalf("mode=%q shadow=%q got %v want %v", c.mode, c.shadow, got, c.want)
		}
	}
}
