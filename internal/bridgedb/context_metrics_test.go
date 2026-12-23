package bridgedb

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
)

func TestContextMetricsRoundTripAndReplace(t *testing.T) {
	ctx := context.Background()
	s, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "ctx.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	rows := []ContextMetric{
		{ObservedAtMS: 1000, Subject: "s1", Metric: "context.bytes.total", Value: 123, Unit: "bytes",
			Labels: map[string]string{"model": "m"}},
		{ObservedAtMS: 1000, Subject: "s1", Metric: "context.segment.tool_result.bytes", Value: 100, Unit: "bytes"},
	}
	if err := s.ReplaceContextMetrics(ctx, 1000, rows); err != nil {
		t.Fatal(err)
	}
	got, err := s.ContextMetrics(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("rows = %+v", got)
	}

	// Same (source,subject,metric,labels) key is replaced, not appended.
	rows[0].Value = 456
	if err := s.ReplaceContextMetrics(ctx, 2000, rows[:1]); err != nil {
		t.Fatal(err)
	}
	got, err = s.ContextMetrics(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("after replace rows = %d, want 2: %+v", len(got), got)
	}
	for _, m := range got {
		if m.Metric == "context.bytes.total" && (m.Value != 456 || m.ObservedAtMS != 2000) {
			t.Fatalf("replace = %+v", m)
		}
	}

	if err := s.ReplaceContextMetrics(ctx, 3000, []ContextMetric{{Subject: "s1", Metric: "bad metric", Value: 1}}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("invalid metric accepted: %v", err)
	}
	if err := s.ReplaceContextMetrics(ctx, 3000, []ContextMetric{{Subject: "s1", Metric: "ok", Value: 1, Labels: map[string]string{"x": string(make([]byte, 1100))}}}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("oversized labels accepted: %v", err)
	}
}
