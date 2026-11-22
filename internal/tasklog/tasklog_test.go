package tasklog

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAppendReadMergesPhases(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tasks.jsonl")
	start := Record{Phase: "start", Trace: "t1", Kind: "exec", Backend: "colab",
		Mode: "remote", Argv0: "go", EstMB: 800, StartedAt: 10, Reason: "ready"}
	end := Record{Phase: "end", Trace: "t1", ExitCode: 3, DurMS: 1200,
		RemotePID: 42, PeakRSSMB: 512, Truncated: true, EndedAt: 11}
	if err := Append(path, start); err != nil {
		t.Fatal(err)
	}
	if err := Append(path, end); err != nil {
		t.Fatal(err)
	}
	got, err := Read(path, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("got=%+v", got)
	}
	r := got[0]
	if r.Phase != "end" || r.ExitCode != 3 || r.DurMS != 1200 || r.RemotePID != 42 ||
		r.PeakRSSMB != 512 || !r.Truncated || r.Argv0 != "go" || r.Backend != "colab" {
		t.Fatalf("merge=%+v", r)
	}
	if st, err := os.Stat(path); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("mode/stat: %v %v", st, err)
	}
}

func TestReadSkipsBrokenAndOrdersNewest(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tasks.jsonl")
	_ = Append(path, Record{Phase: "start", Trace: "old", StartedAt: 1})
	_ = Append(path, Record{Phase: "start", Trace: "new", StartedAt: 2})
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("not json\n{\"trace\":\"\",\"phase\":\"start\"}\n")
	f.Close()
	got, err := Read(path, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Trace != "new" {
		t.Fatalf("got=%+v", got)
	}
}

func TestReadMissingIsEmpty(t *testing.T) {
	got, err := Read(filepath.Join(t.TempDir(), "nope.jsonl"), 10)
	if err != nil || len(got) != 0 {
		t.Fatalf("got=%v err=%v", got, err)
	}
}

func TestAppendRotates(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tasks.jsonl")
	old := MaxBytes
	MaxBytes = 50
	t.Cleanup(func() { MaxBytes = old })
	for i := 0; i < 3; i++ {
		if err := Append(path, Record{Phase: "start", Trace: "t", StartedAt: int64(i), Error: "0123456789012345678901234567890123456789"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(path + ".1"); err != nil {
		t.Fatalf("应有轮转文件: %v", err)
	}
	got, err := Read(path, 0)
	if err != nil || len(got) == 0 {
		t.Fatalf("轮转后当前文件应可读: %v %v", got, err)
	}
}

func TestTailBufferKeepsLastBytes(t *testing.T) {
	tb := NewTail(10)
	_, _ = tb.Write([]byte("0123456789abc"))
	if got := tb.String(); got != "3456789abc" {
		t.Fatalf("tail=%q", got)
	}
	_, _ = tb.Write([]byte("XYZ"))
	if got := tb.String(); got != "6789abcXYZ" {
		t.Fatalf("tail=%q", got)
	}
}

func TestStderrTailMerges(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tasks.jsonl")
	_ = Append(path, Record{Phase: "start", Trace: "t", StartedAt: 1})
	_ = Append(path, Record{Phase: "end", Trace: "t", StderrTail: "boom", ExitCode: 3, EndedAt: 2})
	recs, err := Read(path, 0)
	if err != nil || len(recs) != 1 || recs[0].StderrTail != "boom" || recs[0].ExitCode != 3 {
		t.Fatalf("recs=%+v err=%v", recs, err)
	}
}

func TestReadMergesFallbackAttempts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tasks.jsonl")
	base := int64(1700000000000)
	rows := []Record{
		{Phase: "start", Trace: "tr-f", Kind: "exec", Backend: "colab", Mode: "remote",
			StartedAt: base, QueuedMS: 500},
		{Phase: "end", Trace: "tr-f", Backend: "colab", Mode: "remote",
			ExitCode: 1, Error: "503", ErrorCode: "backend_unavailable",
			EndedAt: base + 100, DurMS: 100, RemotePID: 11, PeakRSSMB: 20},
		{Phase: "start", Trace: "tr-f", Kind: "exec", Backend: "agent", Mode: "remote",
			FallbackFrom: "colab", Reason: "ready"},
		{Phase: "end", Trace: "tr-f", Backend: "agent", Mode: "remote",
			ExitCode: 0, EndedAt: base + 300, DurMS: 200},
	}
	for _, r := range rows {
		if err := Append(path, r); err != nil {
			t.Fatal(err)
		}
	}
	recs, err := Read(path, 10)
	if err != nil || len(recs) != 1 {
		t.Fatalf("Read = %+v err=%v", recs, err)
	}
	got := recs[0]
	if got.Backend != "agent" || got.FallbackFrom != "colab" {
		t.Fatalf("fallback 上下文错误: %+v", got)
	}
	if got.ExitCode != 0 || got.Error != "" || got.ErrorCode != "" {
		t.Fatalf("成功记录不应保留上次失败: %+v", got)
	}
	if got.StartedAt != base || got.QueuedMS != 500 {
		t.Fatalf("首次开始/排队时间丢失: %+v", got)
	}
	if got.DurMS != 200 || got.RemotePID != 0 || got.PeakRSSMB != 0 {
		t.Fatalf("最终尝试字段错误: %+v", got)
	}
}
