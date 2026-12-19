package lanequeue

import (
	"context"
	"testing"
	"time"
)

func TestNoDefaultQueueDepthCap(t *testing.T) {
	s, _ := testStore(t, 0)
	ctx := context.Background()
	// 旧默认 MaxDepth=26，第 27 个会 429。
	for i := 0; i < 40; i++ {
		if _, err := s.Enqueue(ctx, EnqueueRequest{
			DispatchID: "nodepth-" + time.Unix(int64(i), 0).Format("150405"),
			AgentType:  "pi", WorkingDir: "/work/x", TTL: time.Hour,
		}); err != nil {
			t.Fatalf("默认深度帽挡住了第 %d 个队列项: %v", i+1, err)
		}
	}
	st, err := s.Stats(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if st.MaxDepth != 0 {
		t.Fatalf("默认 MaxDepth 应为 0（不限），得到 %d", st.MaxDepth)
	}
}
