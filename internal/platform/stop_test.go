package platform

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"reflect"
	"testing"
	"time"
)

// 场景表（冻结）：信号三场景
// 停 turn 保会话（只 interrupt，不杀进程）；停 session 保转录
// （优雅整树→宽限→强杀整树→验无孤儿）；强杀不留孤儿（直接 kill 整树+验）。
// exec 杀树：Term 后宽限内退出不发 Kill；超时发 Kill；Kill 后仍存活报孤儿错误；
// 已死进程不发信号；pid<=1 拒绝。

func TestPlanStopThreeScenarios(t *testing.T) {
	turn, err := PlanStop(StopTurn, 5*time.Second)
	if err != nil || !turn.KeepSession || !turn.KeepTranscript ||
		!reflect.DeepEqual(turn.Actions, []StopAction{ActionInterruptTurn}) {
		t.Errorf("turn plan=%+v err=%v", turn, err)
	}
	sess, err := PlanStop(StopSession, 5*time.Second)
	if err != nil || sess.KeepSession || !sess.KeepTranscript || sess.Grace != 5*time.Second ||
		!reflect.DeepEqual(sess.Actions, []StopAction{ActionGracefulTree, ActionWaitGrace, ActionKillTree, ActionVerifyNoOrphan}) {
		t.Errorf("session plan=%+v err=%v", sess, err)
	}
	force, err := PlanStop(ForceKill, 5*time.Second)
	if err != nil || force.KeepSession || force.Grace != 0 ||
		!reflect.DeepEqual(force.Actions, []StopAction{ActionKillTree, ActionVerifyNoOrphan}) {
		t.Errorf("force plan=%+v err=%v", force, err)
	}
	if _, err = PlanStop(StopMode(99), time.Second); err == nil {
		t.Error("unknown mode want error")
	}
	if _, err = PlanStop(StopSession, -time.Second); err == nil {
		t.Error("negative grace want error")
	}
	if StopTurn.String() != "stop-turn" || StopSession.String() != "stop-session" || ForceKill.String() != "force-kill" {
		t.Error("mode names drifted")
	}
}

type fakePM struct {
	alive     bool
	signals   []Signal
	groups    []bool
	termKills bool // Term 后即死
	killKills bool // Kill 后才死
	termErr   error
}

func (f *fakePM) ApplyChildAttrs(*exec.Cmd, bool) {}
func (f *fakePM) IsTerminal(*os.File) bool        { return false }
func (f *fakePM) Alive(int) bool                  { return f.alive }
func (f *fakePM) Signal(_ int, sig Signal, group bool) error {
	f.signals = append(f.signals, sig)
	f.groups = append(f.groups, group)
	if sig == SignalTerm {
		if f.termKills {
			f.alive = false
		}
		return f.termErr
	}
	if sig == SignalKill && f.killKills {
		f.alive = false
	}
	return nil
}

func TestTerminateTree(t *testing.T) {
	noSleep := func(time.Duration) {}
	// 宽限内优雅退出：只 Term 整组
	pm := &fakePM{alive: true, termKills: true}
	if err := TerminateTree(context.Background(), pm, 4242, time.Second, 10*time.Millisecond, noSleep); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(pm.signals, []Signal{SignalTerm}) || !pm.groups[0] {
		t.Errorf("signals=%v groups=%v", pm.signals, pm.groups)
	}
	// 超时强杀整树
	pm = &fakePM{alive: true, killKills: true}
	if err := TerminateTree(context.Background(), pm, 4242, 30*time.Millisecond, 10*time.Millisecond, noSleep); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(pm.signals, []Signal{SignalTerm, SignalKill}) {
		t.Errorf("signals=%v", pm.signals)
	}
	// Term 不支持（windows 无真信号）→ 直接 Kill，不卡死
	pm = &fakePM{alive: true, killKills: true, termErr: ErrUnsupportedSignal}
	if err := TerminateTree(context.Background(), pm, 4242, time.Second, 10*time.Millisecond, noSleep); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(pm.signals, []Signal{SignalTerm, SignalKill}) {
		t.Errorf("signals=%v", pm.signals)
	}
	// Kill 后仍存活 = 孤儿错误
	pm = &fakePM{alive: true}
	if err := TerminateTree(context.Background(), pm, 4242, 0, 10*time.Millisecond, noSleep); !errors.Is(err, ErrOrphanRemains) {
		t.Errorf("err=%v want ErrOrphanRemains", err)
	}
	// 已死不发信号；pid<=1 拒绝
	pm = &fakePM{alive: false}
	if err := TerminateTree(context.Background(), pm, 4242, time.Second, 10*time.Millisecond, noSleep); err != nil || len(pm.signals) != 0 {
		t.Errorf("dead: err=%v signals=%v", err, pm.signals)
	}
	if err := TerminateTree(context.Background(), pm, 1, time.Second, 10*time.Millisecond, noSleep); err == nil {
		t.Error("pid=1 want error")
	}
}
