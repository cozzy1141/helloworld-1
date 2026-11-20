package sessionlog

import (
	"path/filepath"
	"testing"
)

func TestWriterAndReadTail(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sessions.jsonl")
	w := NewWriter(path, "sess-1", "/work/okx")
	w.Emit(KindStart, "", "", 0, false)
	w.Emit(KindRoute, "agent-b", "", 0, false)
	w.Emit(KindRetry, "agent-b", "net reset", 0, false)
	w.Emit(KindEnd, "agent-b", "aborted", 137, true)

	events := ReadTail(path, 100)
	if len(events) != 4 {
		t.Fatalf("期望 4 条事件, 得到 %d", len(events))
	}
	if events[0].Kind != KindStart || events[3].Kind != KindEnd {
		t.Fatalf("事件顺序错误: first=%s last=%s", events[0].Kind, events[3].Kind)
	}
	if events[3].Code != 137 || !events[3].Fail {
		t.Fatalf("END 事件字段错误: %+v", events[3])
	}
	// MS 应随时间递增。
	if events[3].MS < events[0].MS {
		t.Fatal("MS 未递增")
	}
}

func TestBuildSessions(t *testing.T) {
	events := []Event{
		{TS: 1, ID: "a", Kind: KindStart},
		{TS: 2, ID: "a", Kind: KindRoute, Backend: "agent-b"},
		{TS: 3, ID: "a", Kind: KindRetry},
		{TS: 4, ID: "a", Kind: KindResume},
		{TS: 5, ID: "a", Kind: KindEnd, Code: 0},
		{TS: 6, ID: "b", Kind: KindStart},
		{TS: 7, ID: "b", Kind: KindFallback, Fail: true, Reason: "unreachable"},
	}
	sessions := BuildSessions(events)
	if len(sessions) != 2 {
		t.Fatalf("期望 2 个会话, 得到 %d", len(sessions))
	}
	// 按开始时间倒序：b 在前。
	if sessions[0].ID != "b" || sessions[1].ID != "a" {
		t.Fatalf("会话排序错误: %s, %s", sessions[0].ID, sessions[1].ID)
	}
	a := sessions[1]
	if a.State != "success" || a.Retries != 1 || a.Backend != "agent-b" {
		t.Fatalf("会话 a 聚合错误: %+v", a)
	}
	b := sessions[0]
	if b.State != "fallback" || !b.FellBack || !b.Fail {
		t.Fatalf("会话 b 聚合错误: %+v", b)
	}
}

func TestFailureEvents(t *testing.T) {
	events := []Event{
		{TS: 1, ID: "a", Kind: KindStart},
		{TS: 2, ID: "a", Kind: KindRoute},
		{TS: 3, ID: "a", Kind: KindDisconnect, Reason: "reset"},
		{TS: 4, ID: "a", Kind: KindRetry},
		{TS: 5, ID: "a", Kind: KindEnd, Code: 137},
		{TS: 6, ID: "b", Kind: KindStart},
		{TS: 7, ID: "b", Kind: KindEnd, Code: 0},
	}
	fails := FailureEvents(events)
	// 应有 2 条: DISCONNECT(ts3) 和 END code=137(ts5)，按时间倒序。
	if len(fails) != 2 {
		t.Fatalf("期望 2 条失败事件, 得到 %d", len(fails))
	}
	if fails[0].TS != 5 || fails[1].TS != 3 {
		t.Fatalf("失败事件排序错误: ts=%d,%d", fails[0].TS, fails[1].TS)
	}
}

func TestNilWriterNoop(t *testing.T) {
	var w *Writer
	w.Emit(KindStart, "", "", 0, false) // 不应 panic
}

// ---- 会话可视化改进相关测试 ----

func TestReadTailLargeFile(t *testing.T) {
	// 造一个超过单块(64KB)的文件，验证尾部 Seek 读取仍正确返回最后 N 条。
	path := filepath.Join(t.TempDir(), "sessions.jsonl")
	w := NewWriter(path, "", "")
	total := 3000
	for i := 0; i < total; i++ {
		w.Emit(KindHeartbeat, "agent", "", 0, false)
	}
	events := ReadTail(path, 100)
	if len(events) != 100 {
		t.Fatalf("期望尾部 100 条, 得到 %d", len(events))
	}
	// 尾部读取应保持正序，最后一条是最后写入的。
	if events[len(events)-1].MS < events[0].MS {
		t.Fatal("尾部事件未保持时间正序")
	}
}

func TestBuildSessionsHeartbeatKeepsRunning(t *testing.T) {
	// 有 START/CONNECT + 心跳、无 END → running，且 LastActive 被心跳刷新。
	events := []Event{
		{TS: 100, ID: "live", Kind: KindStart},
		{TS: 101, ID: "live", Kind: KindRoute, Backend: "agent"},
		{TS: 102, ID: "live", Kind: KindConnect, Backend: "agent"},
		{TS: 120, ID: "live", Kind: KindHeartbeat},
		{TS: 140, ID: "live", Kind: KindHeartbeat},
		{TS: 50, ID: "old", Kind: KindStart},
		{TS: 55, ID: "old", Kind: KindEnd, Code: 0},
	}
	sessions := BuildSessions(events)
	if len(sessions) != 2 {
		t.Fatalf("期望 2 个会话, 得到 %d", len(sessions))
	}
	// 运行中会话置顶。
	if sessions[0].ID != "live" || sessions[0].State != "running" {
		t.Fatalf("运行中会话未置顶: id=%s state=%s", sessions[0].ID, sessions[0].State)
	}
	if sessions[0].LastActive != 140 {
		t.Fatalf("LastActive 未被心跳刷新: %d", sessions[0].LastActive)
	}
	if sessions[0].DurationS != 40 {
		t.Fatalf("运行中时长应为 140-100=40, 得到 %d", sessions[0].DurationS)
	}
	if sessions[1].State != "success" || sessions[1].DurationS != 5 {
		t.Fatalf("结束会话状态/时长错误: state=%s dur=%d", sessions[1].State, sessions[1].DurationS)
	}
}

func TestBuildSessionsRunningSortBeforeNewerEnded(t *testing.T) {
	// 结束会话开始时间更晚，但运行中会话仍应置顶。
	events := []Event{
		{TS: 10, ID: "live", Kind: KindStart},
		{TS: 12, ID: "live", Kind: KindHeartbeat},
		{TS: 100, ID: "done", Kind: KindStart},
		{TS: 101, ID: "done", Kind: KindEnd, Code: 0},
	}
	sessions := BuildSessions(events)
	if sessions[0].ID != "live" {
		t.Fatalf("运行中会话应置顶, 实际首位=%s", sessions[0].ID)
	}
}

func TestKindLabelHeartbeat(t *testing.T) {
	if got := KindLabel(KindHeartbeat); got != "活动" {
		t.Fatalf("心跳标签错误: %s", got)
	}
}
