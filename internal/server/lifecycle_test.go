package server

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/proto"
)

// 整个包的测试跑完后，状态机不得被违反过一次。
// 这把"每条路径上的每次状态变化都合法"变成了所有会话测试共同的断言。
func TestMain(m *testing.M) {
	code := m.Run()
	if n := illegalTransitions.Load(); n != 0 {
		fmt.Fprintf(os.Stderr, "FAIL: 会话状态机被违反 %d 次（搜日志里的 \"BUG session illegal transition\"）\n", n)
		code = 1
	}
	os.Exit(code)
}

func listSessions(t *testing.T, tsURL string) proto.Sessions {
	t.Helper()
	out := execClient(tsURL).Sessions(context.Background())
	if out.ErrText != "" {
		t.Fatalf("GET /v1/sessions: %s", out.ErrText)
	}
	return out
}

func findSession(t *testing.T, tsURL, id string) *proto.SessionInfo {
	t.Helper()
	for _, s := range listSessions(t, tsURL).List {
		if s.ID == id {
			s := s
			return &s
		}
	}
	return nil
}

func waitState(t *testing.T, tsURL, id, want string) proto.SessionInfo {
	t.Helper()
	var last string
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if s := findSession(t, tsURL, id); s != nil {
			if last = s.State; last == want {
				return *s
			}
		} else {
			last = "(absent)"
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("会话 %s 未进入 %s，当前 %s", id, want, last)
	return proto.SessionInfo{}
}

// 一条会话走完整个生命周期，每个阶段都能从 /v1/sessions 看到对应的状态与记账。
func TestLifecycleObservableEndToEnd(t *testing.T) {
	root := t.TempDir()
	ts, _ := engineServer(t, Config{AllowedRoots: []string{root}, MaxSessions: 2, SessionDetachGrace: 30 * time.Second})
	// 收到 "quit" 才退出，退出码 9。
	argv := []string{"sh", "-c", `echo ready; while read l; do [ "$l" = quit ] && exit 9; echo "got $l"; done`}

	if got := listSessions(t, ts.URL); len(got.List) != 0 || got.Max != 2 || got.GraceS != 30 {
		t.Fatalf("初始应为空表：%+v", got)
	}

	// ACTIVE
	c1 := dialHello(t, ts.URL, root, argv, v2Hello("life", "tok", 0, true))
	c1.read(2*time.Second, true, c1.has("ready\n"))
	s := waitState(t, ts.URL, "life", "ACTIVE")
	if !s.Attached || s.Attaches != 1 || !s.Resumable || s.PID == 0 || s.Cwd != root || s.OutSeq == 0 {
		t.Fatalf("ACTIVE 记账不对：%+v", s)
	}
	if !strings.Contains(s.Cmd, "sh -c") {
		t.Fatalf("应带命令行：%q", s.Cmd)
	}
	if h := healthOfURL(t, ts.URL); h.Sessions != 1 || h.Suspended != 0 {
		t.Fatalf("health: sessions=%d suspended=%d", h.Sessions, h.Suspended)
	}

	// ACTIVE -> SUSPENDED
	c1.ws.Close()
	s = waitState(t, ts.URL, "life", "SUSPENDED")
	if s.Attached || s.GraceLeftS <= 0 || s.GraceLeftS > 31 {
		t.Fatalf("SUSPENDED 应给出剩余宽限：%+v", s)
	}
	if h := healthOfURL(t, ts.URL); h.Sessions != 1 || h.Suspended != 1 {
		t.Fatalf("挂起期间槽位仍占用：sessions=%d suspended=%d", h.Sessions, h.Suspended)
	}

	// SUSPENDED -> ACTIVE
	c2 := dialHello(t, ts.URL, root, argv, v2Hello("life", "tok", c1.seen, false))
	s = waitState(t, ts.URL, "life", "ACTIVE")
	if s.Attaches != 2 || s.DetachedS != 0 || s.GraceLeftS != 0 {
		t.Fatalf("重连后应清掉挂起记账、接入次数=2：%+v", s)
	}
	c2.stdin("x\n")
	c2.read(2*time.Second, true, c2.has("got x\n"))
	if s := findSession(t, ts.URL, "life"); s.StdinOff != 2 || s.OutAcked == 0 {
		t.Fatalf("stdin/确认记账不对：%+v", s)
	}

	// ACTIVE -> SUSPENDED -> EXITED（离线期间进程退出）
	c2.stdin("quit\n")
	c2.ws.Close()
	s = waitState(t, ts.URL, "life", "EXITED")
	if s.ExitCode == nil || *s.ExitCode != 9 {
		t.Fatalf("EXITED 应带退出码 9：%+v", s)
	}
	if h := healthOfURL(t, ts.URL); h.Sessions != 0 {
		t.Fatalf("进程退出即归还槽位：sessions=%d", h.Sessions)
	}

	// EXITED -> DESTROYED（退出码被取走）
	c3 := dialHello(t, ts.URL, root, argv, v2Hello("life", "tok", c2.seen, false))
	c3.read(2*time.Second, true, func() bool { return false })
	if c3.exit == nil || *c3.exit != 9 {
		t.Fatalf("重连应取到退出码：%v", c3.exit)
	}
	waitFor(t, 2*time.Second, "退出码送达后会话出表", func() bool { return findSession(t, ts.URL, "life") == nil })
}

// 排队是严格 FIFO：先到先得，槽位直接移交队首；位置随前面的人离开而前移。
func TestQueueIsFIFOWithLivePositions(t *testing.T) {
	srv := New(Config{MaxJobs: 1, MaxSessions: 1, AllowSession: true, SessionQueueWait: 10 * time.Second})
	if err := srv.waitSessionSlot(context.Background(), nil); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var order []string
	pos := map[string][]int{}
	var wg sync.WaitGroup
	enqueue := func(name string, ctx context.Context) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			err := srv.waitSessionSlotFor(ctx, name, "/w/"+name, func(p int) {
				mu.Lock()
				if n := len(pos[name]); n == 0 || pos[name][n-1] != p {
					pos[name] = append(pos[name], p)
				}
				mu.Unlock()
			})
			mu.Lock()
			if err == nil {
				order = append(order, name)
			} else {
				order = append(order, name+":"+err.Error())
			}
			mu.Unlock()
		}()
	}
	queued := func(n int) func() bool {
		return func() bool { return srv.sessionsSnapshot().Queued == n }
	}
	enqueue("a", context.Background())
	waitFor(t, time.Second, "a 入队", queued(1))
	bctx, bcancel := context.WithCancel(context.Background())
	enqueue("b", bctx)
	waitFor(t, time.Second, "b 入队", queued(2))
	enqueue("c", context.Background())
	waitFor(t, time.Second, "c 入队", queued(3))

	snap := srv.sessionsSnapshot()
	for i, want := range []string{"a", "b", "c"} {
		if s := snap.List[i]; s.ID != want || s.State != "QUEUED" || s.QueuePos != i+1 || s.Cwd != "/w/"+want {
			t.Fatalf("队列第 %d 位应是 %s：%+v", i+1, want, s)
		}
	}
	// 有人排队时，新来的不能靠"刚好有空位"插队。
	if srv.tryAcquireSessionSlot() {
		t.Fatal("有人排队时不应能直接拿到槽位")
	}

	bcancel() // b 放弃：c 从第 3 位前移到第 2 位
	waitFor(t, time.Second, "b 离队", queued(2))
	waitFor(t, time.Second, "c 的位置前移到 2", func() bool {
		mu.Lock()
		defer mu.Unlock()
		p := pos["c"]
		return len(p) > 0 && p[len(p)-1] == 2
	})

	srv.releaseSession() // 移交给 a
	waitFor(t, time.Second, "a 出队", queued(1))
	if got := srv.sessionsSnapshot(); got.Running != 1 {
		t.Fatalf("槽位移交后占用数应仍为 1，得到 %d", got.Running)
	}
	// 第一次移交只能落在 a 头上：等它确认拿到，此时 c 必须仍在排队。
	waitFor(t, time.Second, "a 拿到槽位", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(order) == 2 && order[1] == "a"
	})
	if got := srv.sessionsSnapshot(); got.Queued != 1 || got.List[0].ID != "c" {
		t.Fatalf("a 出队后 c 应仍在排队：%+v", got)
	}
	srv.releaseSession() // 移交给 c
	wg.Wait()

	mu.Lock()
	defer mu.Unlock()
	if strings.Join(order, ",") != "b:context canceled,a,c" {
		t.Fatalf("出队顺序应为 a 先于 c（b 取消）：%v", order)
	}
	if fmt.Sprint(pos["a"]) != "[1]" || fmt.Sprint(pos["c"]) != "[3 2 1]" {
		t.Fatalf("位置反馈不对：a=%v c=%v", pos["a"], pos["c"])
	}
	srv.releaseSession()
	if got := srv.sessionsSnapshot(); got.Running != 0 || got.Queued != 0 {
		t.Fatalf("全部归还后应清零：%+v", got)
	}
}

// 槽位移交与放弃同时发生时不能丢槽位：反复制造这个竞态，最后占用数必须归零。
func TestQueueHandoffAbandonRaceLeaksNoSlot(t *testing.T) {
	srv := New(Config{MaxJobs: 1, MaxSessions: 1, AllowSession: true, SessionQueueWait: 5 * time.Second})
	for i := 0; i < 300; i++ {
		if err := srv.waitSessionSlot(context.Background(), nil); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		res := make(chan error, 1)
		go func() { res <- srv.waitSessionSlot(ctx, nil) }()
		for srv.sessionsSnapshot().Queued != 1 {
			time.Sleep(50 * time.Microsecond)
		}
		go cancel()          // 排队者放弃
		srv.releaseSession() // 与此同时槽位移交
		if err := <-res; err == nil {
			srv.releaseSession() // 它拿到了，就由它归还
		}
		if got := srv.sessionsSnapshot(); got.Running != 0 || got.Queued != 0 {
			t.Fatalf("第 %d 轮后槽位泄漏：%+v", i, got)
		}
	}
}

// 排队的会话在 /v1/sessions 与 health 里可见；队首拿到槽位后成为 ACTIVE。
func TestQueuedSessionVisibleThenActive(t *testing.T) {
	root := t.TempDir()
	ts, _ := engineServer(t, Config{AllowedRoots: []string{root}, MaxSessions: 1,
		SessionDetachGrace: 5 * time.Second, SessionQueueWait: 10 * time.Second})
	c1 := dialHello(t, ts.URL, root, []string{"cat"}, v2Hello("first", "t1", 0, true))

	second := make(chan *rconn, 1)
	go func() { second <- dialHello(t, ts.URL, root, []string{"cat"}, v2Hello("second", "t2", 0, true)) }()
	s := waitState(t, ts.URL, "second", "QUEUED")
	if s.QueuePos != 1 || s.PID != 0 || s.Cwd != root {
		t.Fatalf("排队中的会话：%+v", s)
	}
	if h := healthOfURL(t, ts.URL); h.Queued != 1 || h.Sessions != 1 {
		t.Fatalf("health 应报告排队数：queued=%d sessions=%d", h.Queued, h.Sessions)
	}

	// 第一条会话结束 → 槽位移交 → 第二条开始运行。
	_ = c1.write(proto.CtrlFrame(proto.Ctrl{EOF: true}))
	c1.read(2*time.Second, true, func() bool { return false })
	c2 := <-second
	if c2.wel.Resync || c2.wel.SessionID != "second" {
		t.Fatalf("出队后应正常建立：%+v", c2.wel)
	}
	waitState(t, ts.URL, "second", "ACTIVE")
	if h := healthOfURL(t, ts.URL); h.Queued != 0 {
		t.Fatalf("出队后 queued 应归零：%d", h.Queued)
	}
}

// 按 id 销毁：进程组被回收，会话出表，槽位归还；未知 id 404；未签名 401。
func TestSessionKillByID(t *testing.T) {
	root := t.TempDir()
	ts, srv := engineServer(t, Config{AllowedRoots: []string{root}, SessionDetachGrace: time.Minute})
	c := dialHello(t, ts.URL, root, []string{"sleep", "60"}, v2Hello("victim", "tok", 0, true))
	pid := sessionPID(t, srv, "victim")
	c.ws.Close()
	waitState(t, ts.URL, "victim", "SUSPENDED")

	cl := execClient(ts.URL)
	if err := cl.KillSession(context.Background(), "no-such"); err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("未知 id 应 404：%v", err)
	}
	resp, err := http.Post(ts.URL+"/v1/sessions/kill", "application/json", strings.NewReader(`{"id":"victim"}`))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized || !pidAlive(pid) {
		t.Fatalf("未签名的销毁请求应 401 且无效果：%d", resp.StatusCode)
	}

	if err := cl.KillSession(context.Background(), "victim"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, 4*time.Second, "进程被回收", func() bool { return !pidAlive(pid) })
	waitFor(t, 2*time.Second, "会话出表且槽位归还", func() bool {
		return findSession(t, ts.URL, "victim") == nil && healthOfURL(t, ts.URL).Sessions == 0
	})
	// 被销毁的会话不能再接回。
	c2 := dialHello(t, ts.URL, root, []string{"sleep", "60"}, v2Hello("victim", "tok", 0, false))
	if c2.wel.Reason != "unknown_session" {
		t.Fatalf("销毁后恢复应得到 unknown_session：%+v", c2.wel)
	}
}

// 列表里不出现恢复令牌，命令行里的密钥被脱敏。
func TestSessionListLeaksNoSecrets(t *testing.T) {
	root := t.TempDir()
	ts, _ := engineServer(t, Config{AllowedRoots: []string{root}, SessionDetachGrace: 5 * time.Second})
	dialHello(t, ts.URL, root, []string{"sh", "-c", "sleep 5", "--token", "s3cr3t-value"}, v2Hello("sec", "resume-token-XYZ", 0, true))
	waitState(t, ts.URL, "sec", "ACTIVE")
	resp := signedGet(t, ts.URL, "/v1/sessions", "")
	defer resp.Body.Close()
	buf := make([]byte, 8192)
	n, _ := resp.Body.Read(buf)
	body := string(buf[:n])
	if strings.Contains(body, "resume-token-XYZ") {
		t.Fatalf("列表泄漏了恢复令牌：%s", body)
	}
	if strings.Contains(body, "s3cr3t-value") {
		t.Fatalf("命令行密钥未脱敏：%s", body)
	}
}

// 旧式会话同样进入生命周期表（不可恢复、断开即销毁）。
func TestLegacySessionInLifecycleTable(t *testing.T) {
	root := t.TempDir()
	ts, _ := engineServer(t, Config{AllowedRoots: []string{root}, SessionDetachGrace: time.Minute})
	conn := dialSession(t, ts, root, "sleep", "30")
	waitSessions(t, ts, 1)
	list := listSessions(t, ts.URL).List
	if len(list) != 1 || list[0].State != "ACTIVE" || list[0].Resumable {
		t.Fatalf("旧式会话应以 ACTIVE、不可恢复出现：%+v", list)
	}
	conn.Close()
	waitFor(t, 5*time.Second, "旧式会话断开即出表", func() bool { return len(listSessions(t, ts.URL).List) == 0 })
}
