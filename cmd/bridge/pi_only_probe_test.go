package main

import "testing"

func TestPiOnlyProbeReportExact(t *testing.T) {
	want := "pi_only_distributor=ok pi_default=on claude_default=off opencode_default=off keep2=pi,loader"
	if got := piOnlyProbeReport(); got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}
