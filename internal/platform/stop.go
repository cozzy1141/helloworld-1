package platform

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// StopMode 是停止语义三场景（relay-multi-3 规格 §1.3）：四端同判据，
// 差异只在 ProcessManager.Signal 的平台实现（进程组 / Job Object /
// taskkill /T / Actions cancel）。
type StopMode int

const (
	StopTurn    StopMode = iota // 停 turn 保会话：只 interrupt，不杀进程
	StopSession                 // 停 session 保转录：优雅整树→宽限→强杀→验孤儿
	ForceKill                   // 强杀不留孤儿：直接 kill 整树→验孤儿
)

func (m StopMode) String() string {
	switch m {
	case StopTurn:
		return "stop-turn"
	case StopSession:
		return "stop-session"
	case ForceKill:
		return "force-kill"
	default:
		return fmt.Sprintf("StopMode(%d)", int(m))
	}
}

// StopAction 是停止计划的一步，执行端按序执行并逐项记回执。
type StopAction string

const (
	ActionInterruptTurn  StopAction = "interrupt-turn"
	ActionGracefulTree   StopAction = "graceful-tree"
	ActionWaitGrace      StopAction = "wait-grace"
	ActionKillTree       StopAction = "kill-tree"
	ActionVerifyNoOrphan StopAction = "verify-no-orphan"
)

// StopPlan 是 PlanStop 的纯函数结果：KeepSession/KeepTranscript 明示
// 该场景保什么，Actions 是机器可执行的步骤序。
type StopPlan struct {
	Mode           StopMode
	KeepSession    bool
	KeepTranscript bool
	Grace          time.Duration
	Actions        []StopAction
}

// PlanStop 把停止场景编译为计划。grace 只对 StopSession 有意义，
// 其余场景归零，避免调用方误以为 turn/强杀会等宽限。
func PlanStop(mode StopMode, grace time.Duration) (StopPlan, error) {
	if grace < 0 {
		return StopPlan{}, fmt.Errorf("platform: negative grace %v", grace)
	}
	switch mode {
	case StopTurn:
		return StopPlan{Mode: mode, KeepSession: true, KeepTranscript: true,
			Actions: []StopAction{ActionInterruptTurn}}, nil
	case StopSession:
		return StopPlan{Mode: mode, KeepTranscript: true, Grace: grace,
			Actions: []StopAction{ActionGracefulTree, ActionWaitGrace, ActionKillTree, ActionVerifyNoOrphan}}, nil
	case ForceKill:
		return StopPlan{Mode: mode,
			Actions: []StopAction{ActionKillTree, ActionVerifyNoOrphan}}, nil
	default:
		return StopPlan{}, fmt.Errorf("platform: unknown stop mode %d", int(mode))
	}
}

// ErrOrphanRemains 表示强杀整树后根进程仍存活（孤儿未清），
// 调用方须记 failure_class 并换候选，不得当停止成功。
var ErrOrphanRemains = errors.New("platform: process tree still alive after kill")

// TerminateTree 执行 StopSession 的进程部分：Term 整组/整树，宽限内
// 退出则不发 Kill；超时或 Term 不支持（windows 无真信号）则 Kill
// 整树；Kill 后仍存活返回 ErrOrphanRemains。sleep 可注入以便确定性
// 测试，nil 用 time.Sleep；poll<=0 取 50ms。ctx 取消跳过剩余宽限
// 直接强杀（停止语义不因调用方取消而放弃清孤儿）。
func TerminateTree(ctx context.Context, pm ProcessManager, pid int, grace, poll time.Duration, sleep func(time.Duration)) error {
	if pid <= 1 {
		return fmt.Errorf("platform: refusing to terminate pid %d", pid)
	}
	if !pm.Alive(pid) {
		return nil
	}
	if sleep == nil {
		sleep = time.Sleep
	}
	if poll <= 0 {
		poll = 50 * time.Millisecond
	}
	if err := pm.Signal(pid, SignalTerm, true); err == nil {
		for waited := time.Duration(0); waited < grace && pm.Alive(pid); waited += poll {
			if ctx.Err() != nil {
				break
			}
			sleep(poll)
		}
		if !pm.Alive(pid) {
			return nil
		}
	} else if !errors.Is(err, ErrUnsupportedSignal) && !pm.Alive(pid) {
		return nil // Term 报错但进程已死：目标达成
	}
	if err := pm.Signal(pid, SignalKill, true); err != nil && pm.Alive(pid) {
		return fmt.Errorf("platform: kill tree pid %d: %w", pid, err)
	}
	if pm.Alive(pid) {
		return fmt.Errorf("%w: pid %d", ErrOrphanRemains, pid)
	}
	return nil
}
