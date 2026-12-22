package lanequeue

import (
	"path/filepath"
	"testing"
)

func fixturePath(name string) string {
	return filepath.Join("..", "..", "scripts", "acceptance", "lane-interrupt-rootfix-20261222", "fixtures", name)
}

func TestInspectTranscriptTailGatewayAndRepetition(t *testing.T) {
	ev, err := InspectTranscriptTail(fixturePath("turn_end_upstream_interrupted.jsonl"), 64*1024)
	if err != nil {
		t.Fatal(err)
	}
	if !ev.GatewayInterrupted || ev.StopError != "upstream_interrupted" || ev.StopStatus != 504 {
		t.Fatalf("gateway evidence=%+v", ev)
	}
	rep, err := InspectTranscriptTail(fixturePath("repetition_tool_loop.jsonl"), 64*1024)
	if err != nil {
		t.Fatal(err)
	}
	if rep.RepeatedToolCalls < 3 || rep.RepeatedTool == "" {
		t.Fatalf("repetition evidence=%+v", rep)
	}
	silent, err := InspectTranscriptTail(fixturePath("end_turn_tool_zero_text.jsonl"), 64*1024)
	if err != nil {
		t.Fatal(err)
	}
	if !silent.Silent || !silent.HasTool {
		t.Fatalf("silent evidence=%+v", silent)
	}
}

func TestGatewayInterruptedRules(t *testing.T) {
	cases := []struct {
		reason, errText string
		status          int
		want            bool
	}{
		{"rejected", "upstream_interrupted", 504, true},
		{"rejected", "upstream_interrupted", 429, true},
		{"rejected", "", 429, true},
		{"rejected", "", 504, true},
		{"end_turn", "upstream_interrupted", 0, true},
		{"end_turn", "", 0, false},
		{"rejected", "", 500, false},
	}
	for _, tc := range cases {
		if got := isGatewayInterrupted(tc.reason, tc.errText, tc.status); got != tc.want {
			t.Fatalf("isGatewayInterrupted(%q,%q,%d)=%v want %v", tc.reason, tc.errText, tc.status, got, tc.want)
		}
	}
}
