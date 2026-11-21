// Package session 是会话生命周期的纯逻辑：状态机与重连退避。
// 刻意与网络、进程解耦，便于单测；执行端的会话引擎（internal/server）
// 每次状态变化都用这里的转换表做校验。
package session

import "fmt"

// State 是执行端一条会话的生命周期状态。
//
//	          attach                  进程退出              exit 送达 / 宽限到期
//	QUEUED ──────────► ACTIVE ◄─────► SUSPENDED ──┐
//	   │                 │   detach/attach        ├──► EXITED ──────────► DESTROYED
//	   │                 └────────────────────────┘                          ▲
//	   └── 排队超时 / 客户端离开 ─────────────────────────────────────────────┤
//	        ACTIVE / SUSPENDED ── 销毁（宽限到期、client close、kill、停机）──┘
//
// 本地回落（FALLBACK）不是执行端的状态：那是控制面 shim 的决定，记录在
// sessionlog 的事件流里。
type State string

const (
	// StateQueued：会话槽位已满，连接在排队；还没有进程。
	StateQueued State = "QUEUED"
	// StateActive：进程在跑，有一条附件（WebSocket）连着。
	StateActive State = "ACTIVE"
	// StateSuspended：进程在跑，附件断了；输出进环，等待在宽限期内重连。
	StateSuspended State = "SUSPENDED"
	// StateExited：进程已退出、输出已读完；退出码与尾部输出等待被取走。
	StateExited State = "EXITED"
	// StateDestroyed：终态。进程组已回收，会话从注册表移除。
	StateDestroyed State = "DESTROYED"
)

var allowedTransitions = map[State]map[State]bool{
	StateQueued:    {StateActive: true, StateDestroyed: true},
	StateActive:    {StateSuspended: true, StateExited: true, StateDestroyed: true},
	StateSuspended: {StateActive: true, StateExited: true, StateDestroyed: true},
	StateExited:    {StateDestroyed: true},
	StateDestroyed: {},
}

// CanTransition 判断 from -> to 是否合法。
func CanTransition(from, to State) bool {
	return allowedTransitions[from][to]
}

// Terminal 报告 s 是否为终态。
func (s State) Terminal() bool { return s == StateDestroyed }

// Running 报告该状态下进程是否仍在运行（占着会话槽位）。
func (s State) Running() bool { return s == StateActive || s == StateSuspended }

// ErrInvalidTransition 描述非法状态转换。
type ErrInvalidTransition struct{ From, To State }

func (e ErrInvalidTransition) Error() string {
	return fmt.Sprintf("session: 非法状态转换 %s -> %s", e.From, e.To)
}
