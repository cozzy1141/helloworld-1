package sched

// 租约 warm pool 一期（LEASE-WARM-POOL-1333 / PLAN P1）。
//
// 背景：预热好的空壳租约可以复用，但“复用租约”不等于“复用状态”。
// 一期先把最小闭环收敛成一个显式状态机 + 派发门禁：
//
//	preheat(预热) -> ready(就绪) -> busy(占用)
//	                                  |
//	                                  v
//	                             resetting(重置中) --CompleteReset--> ready
//	                                  |
//	                                  +--Invalidate/FailReset--> invalid(失效) --EvictInvalid--> 驱逐
//
// 关键约束：
//  1. 任务必须显式声明 reset=true；没声明 reset 的任务不进入 warm 池复用。
//  2. 任务声明 hermetic=true 时必须显式声明输入清单（允许空数组），每一项
//     输入都要有合法的规范路径与 sha256；运行时实际观察到的输入必须全部
//     出现在声明里，不能偷偷带入宿主状态。
//  3. 一个槽位释放后立即进入 resetting，只有 CompleteReset 才能回到 ready；
//     reset 未完成时 Acquire 返回 ErrWarmResetIncomplete，绝不派发到旧状态。
//  4. 任何异常都可以 Invalidate 置为 invalid；EvictInvalid 负责从池中驱除。
//
// 本文件不改现有 colab lease 的默认回收/轮转策略：Manager.WarmPool 是可选
// 组件，nil 时所有既有路径行为逐字不变。

import (
	"encoding/hex"
	"errors"
	"fmt"
	"path"
	"sort"
	"strings"
	"sync"
	"time"
)

// WarmPoolState 是 warm pool 槽位的五态模型。
type WarmPoolState string

const (
	// WarmPoolPreheat 预热中：空壳正在拉起，尚不能接任务。
	WarmPoolPreheat WarmPoolState = "preheat"
	// WarmPoolReady 就绪：空壳干净且 reset 已完成，可以接任务。
	WarmPoolReady WarmPoolState = "ready"
	// WarmPoolBusy 占用：任务正在该槽位上执行。
	WarmPoolBusy WarmPoolState = "busy"
	// WarmPoolResetting 重置中：任务已退出，等待 sandbox reset 完成。
	// 此状态严禁接新任务（复用前未完成 reset 不得派发）。
	WarmPoolResetting WarmPoolState = "resetting"
	// WarmPoolInvalid 失效：探活失败/reset 失败/租约丢失等，只能被驱逐。
	WarmPoolInvalid WarmPoolState = "invalid"
)

// Valid 报告状态是否是五态之一。
func (s WarmPoolState) Valid() bool {
	switch s {
	case WarmPoolPreheat, WarmPoolReady, WarmPoolBusy, WarmPoolResetting, WarmPoolInvalid:
		return true
	default:
		return false
	}
}

// warm pool 哨兵错误；调用方用 errors.Is 判定。
var (
	ErrWarmSlotExists              = errors.New("warmpool: slot already exists")
	ErrWarmSlotNotFound            = errors.New("warmpool: slot not found")
	ErrWarmInvalidTransition       = errors.New("warmpool: invalid state transition")
	ErrWarmTaskMismatch            = errors.New("warmpool: task does not own slot")
	ErrWarmNoReadySlot             = errors.New("warmpool: no ready slot")
	ErrWarmNotReady                = errors.New("warmpool: slot is still preheating")
	ErrWarmResetIncomplete         = errors.New("warmpool: reset incomplete; dispatch blocked")
	ErrWarmPoolUnavailable         = errors.New("warmpool: pool not configured")
	ErrWarmTaskIDRequired          = errors.New("warmpool: task id required")
	ErrWarmResetRequired           = errors.New("warmpool: task must declare reset=true")
	ErrWarmHermeticInputsMissing   = errors.New("warmpool: hermetic task must declare inputs")
	ErrWarmHermeticInputInvalid    = errors.New("warmpool: invalid input declaration")
	ErrWarmHermeticInputUndeclared = errors.New("warmpool: undeclared hermetic input")
)

// WarmInput 是任务级 hermetic 输入声明的一项。Hermetic=true 的任务里，
// Path 必须是规范化后不越界的文件名/路径，SHA256 必须是 64 位十六进制
// （可带 sha256: 前缀）。
type WarmInput struct {
	Path     string `json:"path"`
	SHA256   string `json:"sha256,omitempty"`
	ReadOnly bool   `json:"read_only,omitempty"`
}

// WarmTask 是提交到 warm pool 的任务声明。
//
//   - Reset: 必须为 true；声明任务结束后允许/要求重置空壳再复用。
//   - Hermetic: true 表示任务只允许接触显式声明的输入；此时 Inputs 必须
//     显式给出（nil 视为漏声明；无输入也要用空切片 [] 明确声明）。
//   - Inputs: hermetic 输入声明列表。
type WarmTask struct {
	ID       string      `json:"id"`
	Reset    bool        `json:"reset"`
	Hermetic bool        `json:"hermetic"`
	Inputs   []WarmInput `json:"inputs"`
}

// Validate 校验任务级 reset 与 hermetic 输入声明。失败时返回包装了对应
// 哨兵错误的 error，调用方既可用 errors.Is 判定类别，也能看到具体字段。
func (t WarmTask) Validate() error {
	if strings.TrimSpace(t.ID) == "" {
		return fmt.Errorf("%w: task id 不能为空", ErrWarmTaskIDRequired)
	}
	if !t.Reset {
		return fmt.Errorf("%w: task %q 未声明 reset=true，禁止复用 warm 池空壳", ErrWarmResetRequired, t.ID)
	}
	if t.Hermetic {
		if t.Inputs == nil {
			return fmt.Errorf("%w: task %q 声明 hermetic=true 时必须显式声明 inputs（无输入用空数组）",
				ErrWarmHermeticInputsMissing, t.ID)
		}
		return validateWarmInputs(t.Inputs, true)
	}
	// 非 hermetic 任务也校验已声明的输入结构，避免把非法声明带进运行期；
	// 但非 hermetic 不要求每项都有 digest，也不限制未声明的宿主输入。
	return validateWarmInputs(t.Inputs, false)
}

// validateWarmInputs 校验输入声明：路径合法且不重复；requireDigest=true 时
// 每项必须有合法 sha256。
func validateWarmInputs(inputs []WarmInput, requireDigest bool) error {
	seen := make(map[string]string, len(inputs))
	for i, in := range inputs {
		canon, err := canonicalWarmInputPath(in.Path)
		if err != nil {
			return fmt.Errorf("%w: inputs[%d].path=%q: %v", ErrWarmHermeticInputInvalid, i, in.Path, err)
		}
		if prev, dup := seen[canon]; dup {
			return fmt.Errorf("%w: inputs[%d].path=%q 与 %q 规范化后重复（%s）",
				ErrWarmHermeticInputInvalid, i, in.Path, prev, canon)
		}
		seen[canon] = in.Path
		if requireDigest {
			if !validWarmSHA256(in.SHA256) {
				return fmt.Errorf("%w: inputs[%d]（%s）缺少合法 sha256", ErrWarmHermeticInputInvalid, i, canon)
			}
		} else if strings.TrimSpace(in.SHA256) != "" && !validWarmSHA256(in.SHA256) {
			return fmt.Errorf("%w: inputs[%d]（%s）sha256 非法", ErrWarmHermeticInputInvalid, i, canon)
		}
	}
	return nil
}

// CheckHermeticInputs 校验运行时实际观察到的输入是否都在任务声明里。
// 非 hermetic 任务不受限制；hermetic 任务出现任何未声明输入即拒绝派发。
func CheckHermeticInputs(task WarmTask, observed []string) error {
	if err := task.Validate(); err != nil {
		return err
	}
	if !task.Hermetic {
		return nil
	}
	declared := make(map[string]struct{}, len(task.Inputs))
	for _, in := range task.Inputs {
		canon, err := canonicalWarmInputPath(in.Path)
		if err != nil {
			return fmt.Errorf("%w: %v", ErrWarmHermeticInputInvalid, err)
		}
		declared[canon] = struct{}{}
	}
	for _, raw := range observed {
		canon, err := canonicalWarmInputPath(raw)
		if err != nil {
			return fmt.Errorf("%w: observed input %q: %v", ErrWarmHermeticInputInvalid, raw, err)
		}
		if _, ok := declared[canon]; !ok {
			return fmt.Errorf("%w: observed input %q 未在任务 %q 的 inputs 声明中",
				ErrWarmHermeticInputUndeclared, raw, task.ID)
		}
	}
	return nil
}

func canonicalWarmInputPath(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" {
		return "", errors.New("path 为空")
	}
	if strings.ContainsRune(p, 0) {
		return "", errors.New("path 含 NUL")
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return "", errors.New("path 不允许包含 .. 越界段")
		}
	}
	clean := path.Clean(p)
	if clean == "." || clean == "/" {
		return "", errors.New("path 不能是根目录或当前目录")
	}
	return clean, nil
}

func validWarmSHA256(raw string) bool {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimPrefix(s, "sha256:")
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

// WarmPoolSlot 是 warm pool 中的一个可用空壳槽位。
type WarmPoolSlot struct {
	ID             string        `json:"id"`
	Backend        string        `json:"backend,omitempty"`
	LeaseID        string        `json:"lease_id,omitempty"`
	State          WarmPoolState `json:"state"`
	Generation     int64         `json:"generation"`
	AcquireCount   int64         `json:"acquire_count"`
	ResetCount     int64         `json:"reset_count"`
	CurrentTask    string        `json:"current_task,omitempty"`
	LastTask       string        `json:"last_task,omitempty"`
	PreheatedAt    int64         `json:"preheated_at,omitempty"`
	ReadyAt        int64         `json:"ready_at,omitempty"`
	ResettingSince int64         `json:"resetting_since,omitempty"`
	LastResetAt    int64         `json:"last_reset_at,omitempty"`
	UpdatedAt      int64         `json:"updated_at,omitempty"`
	InvalidReason  string        `json:"invalid_reason,omitempty"`
	InvalidatedAt  int64         `json:"invalidated_at,omitempty"`
}

// WarmPool 是并发安全的内存状态机。所有写法都以“当前时间 now”注入，
// 便于单测确定时间戳；零值 now 回退到 time.Now()。
type WarmPool struct {
	mu    sync.Mutex
	slots map[string]*WarmPoolSlot
}

// NewWarmPool 创建空池。
func NewWarmPool() *WarmPool {
	return &WarmPool{slots: map[string]*WarmPoolSlot{}}
}

func warmNow(now time.Time) time.Time {
	if now.IsZero() {
		return time.Now()
	}
	return now
}

func unixOrZero(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.Unix()
}

// AddPreheat 注册一个新的预热中（preheat）空壳槽位。
func (p *WarmPool) AddPreheat(id, backend, leaseID string, now time.Time) (WarmPoolSlot, error) {
	if p == nil {
		return WarmPoolSlot{}, ErrWarmPoolUnavailable
	}
	id = strings.TrimSpace(id)
	if id == "" {
		return WarmPoolSlot{}, fmt.Errorf("%w: slot id 不能为空", ErrWarmInvalidTransition)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.slots == nil {
		p.slots = map[string]*WarmPoolSlot{}
	}
	if _, exists := p.slots[id]; exists {
		return WarmPoolSlot{}, fmt.Errorf("%w: %q", ErrWarmSlotExists, id)
	}
	ts := warmNow(now)
	s := &WarmPoolSlot{
		ID:          id,
		Backend:     strings.TrimSpace(backend),
		LeaseID:     strings.TrimSpace(leaseID),
		State:       WarmPoolPreheat,
		PreheatedAt: ts.Unix(),
		UpdatedAt:   ts.Unix(),
	}
	p.slots[id] = s
	return *s, nil
}

// CompletePreheat 把 preheat 槽位推进到 ready。只有预热成功才允许接任务。
func (p *WarmPool) CompletePreheat(id string, now time.Time) (WarmPoolSlot, error) {
	if p == nil {
		return WarmPoolSlot{}, ErrWarmPoolUnavailable
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	s, ok := p.slots[id]
	if !ok {
		return WarmPoolSlot{}, fmt.Errorf("%w: %q", ErrWarmSlotNotFound, id)
	}
	if s.State != WarmPoolPreheat {
		return WarmPoolSlot{}, fmt.Errorf("%w: %q %s -> ready 不允许（仅 preheat 可完成预热）",
			ErrWarmInvalidTransition, id, s.State)
	}
	ts := warmNow(now).Unix()
	s.State = WarmPoolReady
	s.ReadyAt = ts
	s.UpdatedAt = ts
	return *s, nil
}

// CanDispatch 是只读派发门禁：校验任务声明并确认当前存在可接任务的 ready
// 槽位。没有 ready 但存在 resetting 时返回 ErrWarmResetIncomplete。
func (p *WarmPool) CanDispatch(task WarmTask) error {
	if err := task.Validate(); err != nil {
		return err
	}
	if p == nil {
		return ErrWarmPoolUnavailable
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	_, err := p.pickReadyLocked()
	return err
}

// Acquire 是 warm 池派发门禁：先校验任务级 reset/hermetic 声明，再从 ready
// 槽位中按 ID 稳定选一个置为 busy。若没有 ready 且存在 resetting，则返回
// ErrWarmResetIncomplete，保证“复用前未完成 reset 不得派发”。
func (p *WarmPool) Acquire(task WarmTask, now time.Time) (WarmPoolSlot, error) {
	if err := task.Validate(); err != nil {
		return WarmPoolSlot{}, err
	}
	if p == nil {
		return WarmPoolSlot{}, ErrWarmPoolUnavailable
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	s, err := p.pickReadyLocked()
	if err != nil {
		return WarmPoolSlot{}, err
	}
	ts := warmNow(now).Unix()
	s.State = WarmPoolBusy
	s.CurrentTask = strings.TrimSpace(task.ID)
	s.AcquireCount++
	s.UpdatedAt = ts
	return *s, nil
}

// pickReadyLocked 必须在持锁时调用：选 ID 最小的 ready 槽位，或返回解释性错误。
func (p *WarmPool) pickReadyLocked() (*WarmPoolSlot, error) {
	var ready []*WarmPoolSlot
	var resetting []string
	var preheating []string
	for _, s := range p.slots {
		switch s.State {
		case WarmPoolReady:
			ready = append(ready, s)
		case WarmPoolResetting:
			resetting = append(resetting, s.ID)
		case WarmPoolPreheat:
			preheating = append(preheating, s.ID)
		}
	}
	if len(ready) > 0 {
		sort.Slice(ready, func(i, j int) bool { return ready[i].ID < ready[j].ID })
		return ready[0], nil
	}
	if len(resetting) > 0 {
		sort.Strings(resetting)
		return nil, fmt.Errorf("%w: resetting slots=%s", ErrWarmResetIncomplete, strings.Join(resetting, ","))
	}
	if len(preheating) > 0 {
		sort.Strings(preheating)
		return nil, fmt.Errorf("%w: preheat slots=%s", ErrWarmNotReady, strings.Join(preheating, ","))
	}
	return nil, ErrWarmNoReadySlot
}

// Release 把 busy 槽位推进到 resetting。它不直接回到 ready：必须由执行端
// 完成 sandbox reset 后调用 CompleteReset，避免旧状态被下一个任务复用。
func (p *WarmPool) Release(id, taskID string, now time.Time) (WarmPoolSlot, error) {
	if p == nil {
		return WarmPoolSlot{}, ErrWarmPoolUnavailable
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	s, ok := p.slots[id]
	if !ok {
		return WarmPoolSlot{}, fmt.Errorf("%w: %q", ErrWarmSlotNotFound, id)
	}
	if s.State != WarmPoolBusy {
		return WarmPoolSlot{}, fmt.Errorf("%w: %q %s -> resetting 不允许（仅 busy 可释放）",
			ErrWarmInvalidTransition, id, s.State)
	}
	if strings.TrimSpace(s.CurrentTask) != strings.TrimSpace(taskID) {
		return WarmPoolSlot{}, fmt.Errorf("%w: slot %q 当前任务=%q，释放任务=%q",
			ErrWarmTaskMismatch, id, s.CurrentTask, taskID)
	}
	ts := warmNow(now).Unix()
	s.LastTask = s.CurrentTask
	s.CurrentTask = ""
	s.State = WarmPoolResetting
	s.ResettingSince = ts
	s.UpdatedAt = ts
	return *s, nil
}

// CompleteReset 只在 resetting 状态确认 sandbox 重置完成后调用；成功后回到
// ready 并递增 Generation（代次）。任何其他状态调用都视为非法流转。
func (p *WarmPool) CompleteReset(id string, now time.Time) (WarmPoolSlot, error) {
	if p == nil {
		return WarmPoolSlot{}, ErrWarmPoolUnavailable
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	s, ok := p.slots[id]
	if !ok {
		return WarmPoolSlot{}, fmt.Errorf("%w: %q", ErrWarmSlotNotFound, id)
	}
	if s.State != WarmPoolResetting {
		return WarmPoolSlot{}, fmt.Errorf("%w: %q %s -> ready 不允许（仅 resetting 可完成 reset）",
			ErrWarmInvalidTransition, id, s.State)
	}
	ts := warmNow(now).Unix()
	s.State = WarmPoolReady
	s.Generation++
	s.ResetCount++
	s.ResettingSince = 0
	s.ReadyAt = ts
	s.LastResetAt = ts
	s.UpdatedAt = ts
	return *s, nil
}

// Invalidate 把任意状态（含 resetting）标记为 invalid。失效槽位不会再被
// Acquire 选中，等待 EvictInvalid 从池中驱逐。
func (p *WarmPool) Invalidate(id, reason string, now time.Time) (WarmPoolSlot, error) {
	if p == nil {
		return WarmPoolSlot{}, ErrWarmPoolUnavailable
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	s, ok := p.slots[id]
	if !ok {
		return WarmPoolSlot{}, fmt.Errorf("%w: %q", ErrWarmSlotNotFound, id)
	}
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = "unspecified"
	}
	ts := warmNow(now).Unix()
	s.State = WarmPoolInvalid
	s.InvalidReason = reason
	s.InvalidatedAt = ts
	s.CurrentTask = ""
	s.ResettingSince = 0
	s.UpdatedAt = ts
	return *s, nil
}

// EvictInvalid 驱逐（删除）所有 invalid 槽位并返回被驱逐的快照（按 ID 排序）。
func (p *WarmPool) EvictInvalid() []WarmPoolSlot {
	if p == nil {
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	var ids []string
	for id, s := range p.slots {
		if s.State == WarmPoolInvalid {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	sort.Strings(ids)
	out := make([]WarmPoolSlot, 0, len(ids))
	for _, id := range ids {
		out = append(out, *p.slots[id])
		delete(p.slots, id)
	}
	return out
}

// Slot 返回指定槽位快照。
func (p *WarmPool) Slot(id string) (WarmPoolSlot, bool) {
	if p == nil {
		return WarmPoolSlot{}, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	s, ok := p.slots[id]
	if !ok {
		return WarmPoolSlot{}, false
	}
	return *s, true
}

// Snapshot 返回按 ID 排序的全部槽位快照。
func (p *WarmPool) Snapshot() []WarmPoolSlot {
	if p == nil {
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]WarmPoolSlot, 0, len(p.slots))
	for _, s := range p.slots {
		out = append(out, *s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// DispatchWarmTask 是 Manager 上的 warm 池派发入口：先校验 hermetic 实际
// 输入声明，再走 Acquire 的 reset 门禁。Manager.WarmPool 为 nil 时保持
// 旧行为并显式返回 ErrWarmPoolUnavailable，不会静默放行。
func (m *Manager) DispatchWarmTask(task WarmTask, observedInputs []string, now time.Time) (WarmPoolSlot, error) {
	if m == nil || m.WarmPool == nil {
		return WarmPoolSlot{}, ErrWarmPoolUnavailable
	}
	if err := CheckHermeticInputs(task, observedInputs); err != nil {
		return WarmPoolSlot{}, err
	}
	return m.WarmPool.Acquire(task, now)
}
