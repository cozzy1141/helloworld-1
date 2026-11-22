package main

import (
	"bytes"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/tasklog"
)

func TestWriteTasksAndFind(t *testing.T) {
	recs := []tasklog.Record{
		{Trace: "tr-1", Kind: "exec", Mode: "remote", Backend: "colab",
			StartedAt: 1_700_000_000_000, ExitCode: 0, DurMS: 1234,
			RemotePID: 42, PeakRSSMB: 88, Argv0: "nvidia-smi"},
		{Trace: "tr-2", Kind: "acp", Mode: "local", Backend: "local",
			StartedAt: 1_700_000_100_000, ExitCode: 1, ErrorCode: "adapter_start_failed",
			Adapter: "claude-agent-acp"},
	}
	var b bytes.Buffer
	writeTasks(&b, recs)
	out := b.String()
	for _, want := range []string{"tr-1", "colab", "nvidia-smi", "tr-2",
		"adapter_start_failed", "claude-agent-acp", "88"} {
		if !strings.Contains(out, want) {
			t.Fatalf("输出缺少 %q：\n%s", want, out)
		}
	}
	got, ok := findTask(recs, "tr-2")
	if !ok || got.Kind != "acp" {
		t.Fatalf("findTask = %+v ok=%v", got, ok)
	}
	if _, ok := findTask(recs, "nope"); ok {
		t.Fatal("不存在的 trace 不应命中")
	}
}

func TestWriteTaskDetail(t *testing.T) {
	var b bytes.Buffer
	writeTaskDetail(&b, tasklog.Record{
		Trace: "tr-d", Kind: "exec", Backend: "agent", Mode: "remote",
		Reason: "ready", ExitCode: 0, PeakRSSMB: 12, RemotePID: 7,
	})
	out := b.String()
	for _, want := range []string{"tr-d", "agent", "peak_rss_mb", "12", "remote_pid"} {
		if !strings.Contains(out, want) {
			t.Fatalf("详情缺少 %q：\n%s", want, out)
		}
	}
}
