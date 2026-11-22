package main

import (
	"testing"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/tasklog"
)

func TestSetTaskTarget(t *testing.T) {
	rec := &tasklog.Record{}
	setTaskTarget(rec, preflight.Target{
		Backend: client.Backend{Name: "colab"}, Reason: "colab ready", RemainingS: 120,
	})
	if rec.Backend != "colab" || rec.Mode != "remote" || rec.LeaseRemainingS != 120 {
		t.Fatalf("record = %+v", rec)
	}
	local := &tasklog.Record{}
	setTaskTarget(local, preflight.Target{
		Backend: client.Backend{Name: "local", Local: true}, Reason: "local",
	})
	if local.Mode != "local" {
		t.Fatalf("local mode = %q", local.Mode)
	}
}

func TestCodeOr1(t *testing.T) {
	if codeOr1(0) != 1 || codeOr1(7) != 7 {
		t.Fatalf("codeOr1 语义错误: %d %d", codeOr1(0), codeOr1(7))
	}
}
