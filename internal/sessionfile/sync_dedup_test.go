package sessionfile

// 流量去重 fail-first：不支持 offset 的旧执行端不得每周期 ReadAll 全量。
// 期望：首拉全量、间隔内跳过（零传输）、间隔后全量但只计新增尾部、
// hash 未变零新增、内容分叉才整份替换。

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type countingRemote struct {
	data      []byte
	supported bool
	readAlls  int
}

func (f *countingRemote) ReadFrom(_ context.Context, _ string, off int64) ([]byte, bool, error) {
	if !f.supported {
		return nil, false, nil
	}
	if off >= int64(len(f.data)) {
		return nil, true, nil
	}
	return append([]byte(nil), f.data[off:]...), true, nil
}

func (f *countingRemote) ReadAll(_ context.Context, _ string) ([]byte, error) {
	f.readAlls++
	return append([]byte(nil), f.data...), nil
}

func TestPullerFullFallbackThrottledAndTailOnly(t *testing.T) {
	dir := t.TempDir()
	now := time.Unix(1_700_000_000, 0)
	p := &Puller{
		LocalPath:        filepath.Join(dir, "sid-1.jsonl"),
		LocalCwd:         "/work/demo",
		FullPullInterval: 5 * time.Minute,
		Now:              func() time.Time { return now },
	}
	rr := &countingRemote{supported: false}
	rr.data = []byte(testHeader + "\n" + `{"type":"message","id":1}` + "\n")

	res, err := p.Pull(context.Background(), rr, "/r/sid-1.jsonl")
	if err != nil || !res.Wrote || res.Lines != 2 {
		t.Fatalf("首拉全量: %+v err=%v", res, err)
	}
	if !res.Fallback || res.FallbackSkipped || res.FullBytes != len(rr.data) || res.FallbackHash == "" {
		t.Fatalf("首拉机器行字段: %+v", res)
	}
	if rr.readAlls != 1 {
		t.Fatalf("readAlls=%d want 1", rr.readAlls)
	}

	// 间隔内：远端已增长也不许再全量拉（降频），零传输、零新增。
	rr.data = append(rr.data, []byte(`{"type":"message","id":2}`+"\n")...)
	now = now.Add(20 * time.Second)
	res, err = p.Pull(context.Background(), rr, "/r/sid-1.jsonl")
	if err != nil {
		t.Fatalf("间隔内 Pull: %v", err)
	}
	if rr.readAlls != 1 {
		t.Fatalf("间隔内禁止 ReadAll 全量 fallback，readAlls=%d", rr.readAlls)
	}
	if !res.Fallback || !res.FallbackSkipped || res.NewBytes != 0 || res.Wrote {
		t.Fatalf("间隔内应跳过且零新增: %+v", res)
	}

	// 间隔后：全量拉一次，但只消费/计新增尾部。
	now = now.Add(5 * time.Minute)
	res, err = p.Pull(context.Background(), rr, "/r/sid-1.jsonl")
	if err != nil || rr.readAlls != 2 {
		t.Fatalf("间隔后应全量拉一次: %+v readAlls=%d err=%v", res, rr.readAlls, err)
	}
	wantNew := len(`{"type":"message","id":2}`) + 1
	if res.NewBytes != wantNew || res.FullBytes != len(rr.data) || !res.Wrote || res.Lines != 3 {
		t.Fatalf("只计尾部新增: %+v wantNew=%d", res, wantNew)
	}

	// hash 未变：再过间隔全量拉到同一份，零新增、不重写。
	now = now.Add(5 * time.Minute)
	res, err = p.Pull(context.Background(), rr, "/r/sid-1.jsonl")
	if err != nil || rr.readAlls != 3 {
		t.Fatalf("hash 未变轮: %+v readAlls=%d err=%v", res, rr.readAlls, err)
	}
	if res.NewBytes != 0 || res.Wrote {
		t.Fatalf("hash 未变应零新增不重写: %+v", res)
	}

	// 内容分叉（非前缀）：整份替换路径仍可用。
	rr.data = []byte(testHeader + "\n" + `{"type":"message","id":99}` + "\n")
	now = now.Add(5 * time.Minute)
	res, err = p.Pull(context.Background(), rr, "/r/sid-1.jsonl")
	if err != nil {
		t.Fatalf("分叉 Pull: %v", err)
	}
	if res.Action != MergeDiverged || !strings.Contains(string(p.RemoteContent()), `"id":99`) {
		t.Fatalf("分叉应整份替换远端游标并走 diverged 合并: %+v remote=%s", res, p.RemoteContent())
	}
}

// 默认间隔（未配置）也必须降频：20s 周期不得连拉全量。
func TestPullerFullFallbackDefaultIntervalThrottles(t *testing.T) {
	dir := t.TempDir()
	now := time.Unix(1_700_000_000, 0)
	p := &Puller{LocalPath: filepath.Join(dir, "sid-1.jsonl"), LocalCwd: "/work/demo",
		Now: func() time.Time { return now }}
	rr := &countingRemote{supported: false, data: []byte(testHeader + "\n")}
	if _, err := p.Pull(context.Background(), rr, "/r/sid-1.jsonl"); err != nil {
		t.Fatal(err)
	}
	now = now.Add(20 * time.Second)
	if _, err := p.Pull(context.Background(), rr, "/r/sid-1.jsonl"); err != nil {
		t.Fatal(err)
	}
	if rr.readAlls != 1 {
		t.Fatalf("默认间隔下 20s 内 readAlls=%d want 1", rr.readAlls)
	}
	if DefaultFullPullInterval <= 20*time.Second {
		t.Fatalf("DefaultFullPullInterval=%s 必须显著大于 20s 同步周期", DefaultFullPullInterval)
	}
}
