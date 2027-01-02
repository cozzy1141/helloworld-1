package actionsdispatch

// Actions session relay: a session that dies, is cancelled, times out, or
// hits the 6h Actions wall hands its work to a successor session through a
// checkpoint (persistent surface, never container stdout). All decisions
// here are pure functions so keeper/dispatcher/dash share one judgement:
// bounded 3 attempts, empty checkpoint never dispatches a blank successor,
// 429/quota/6h wall switches account, zombie runs are cancelled only after
// the watchdog decision and relayed only after cancel is confirmed.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"
)

const (
	// MaxRelayAttempt bounds relay rounds: attempt 3 failure escalates to
	// blocked for a human/main-session ruling, never a fourth dispatch.
	MaxRelayAttempt = 3
	// WallMinutes is the GitHub Actions job wall (6h); PrewarmMinutes is
	// when a successor should be pre-dispatched/warmed before the wall.
	WallMinutes    = 360
	PrewarmMinutes = 330
	// MinParallelSamples: below this many measured RSS samples the
	// parallel limit is UNKNOWN, never invented from one sample.
	MinParallelSamples  = 3
	DefaultSafetyFactor = 0.7
	MaxParallel         = 32
	// DefaultWatchdogThreshold: checkpoint staleness beyond this with no
	// byte growth marks a zombie run.
	DefaultWatchdogThreshold = 30 * time.Minute
)

// Checkpoint is the relay handover format v1. Done items must not be
// redone by the successor; Next is what remains; PatchRef points at the
// predecessor patch artifact/branch (a pointer, never inline secrets).
type Checkpoint struct {
	TaskID    string    `json:"task_id"`
	Phase     string    `json:"phase"` // ready|red|green|blue|done|blocked
	Done      []string  `json:"done"`
	Blocked   []string  `json:"blocked"`
	Next      []string  `json:"next"`
	PatchRef  string    `json:"patch_ref,omitempty"`
	Attempt   int       `json:"attempt"`
	UpdatedAt time.Time `json:"updated_at"`
}

var checkpointPhases = map[string]bool{
	"ready": true, "red": true, "green": true,
	"blue": true, "done": true, "blocked": true,
}

func (c Checkpoint) Validate() error {
	if !namePattern.MatchString(c.TaskID) {
		return fmt.Errorf("%w: checkpoint task_id format", ErrValidation)
	}
	if !checkpointPhases[c.Phase] {
		return fmt.Errorf("%w: checkpoint phase %q unknown", ErrValidation, c.Phase)
	}
	if c.Attempt < 0 || c.Attempt > MaxRelayAttempt {
		return fmt.Errorf("%w: checkpoint attempt %d out of range", ErrValidation, c.Attempt)
	}
	if c.UpdatedAt.IsZero() {
		return fmt.Errorf("%w: checkpoint updated_at required", ErrValidation)
	}
	if c.Phase != "done" && len(c.Next) == 0 {
		return fmt.Errorf("%w: checkpoint next required unless phase=done", ErrValidation)
	}
	if len(c.PatchRef) > 512 || strings.ContainsAny(c.PatchRef, " \t\r\n") {
		return fmt.Errorf("%w: checkpoint patch_ref must be a pointer without whitespace", ErrValidation)
	}
	for _, list := range [][]string{c.Done, c.Blocked, c.Next} {
		if len(list) > 100 {
			return fmt.Errorf("%w: checkpoint list too long", ErrValidation)
		}
		for _, s := range list {
			if strings.TrimSpace(s) == "" || len(s) > 2000 {
				return fmt.Errorf("%w: checkpoint entry empty or too long", ErrValidation)
			}
		}
	}
	return nil
}

// ParseCheckpoint strictly decodes checkpoint JSON (unknown fields and
// trailing data are rejected so format drift fails closed).
func ParseCheckpoint(raw []byte) (Checkpoint, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var cp Checkpoint
	if err := dec.Decode(&cp); err != nil {
		return Checkpoint{}, fmt.Errorf("%w: checkpoint malformed: %v", ErrValidation, err)
	}
	if dec.More() {
		return Checkpoint{}, fmt.Errorf("%w: checkpoint trailing data", ErrValidation)
	}
	if cp.Done == nil {
		cp.Done = []string{}
	}
	if cp.Blocked == nil {
		cp.Blocked = []string{}
	}
	if cp.Next == nil {
		cp.Next = []string{}
	}
	if err := cp.Validate(); err != nil {
		return Checkpoint{}, err
	}
	return cp, nil
}

// RebuildContext renders the successor task book: original book plus the
// checkpoint state, so the successor continues instead of restarting.
func (c Checkpoint) RebuildContext(taskBook string) (string, error) {
	if err := c.Validate(); err != nil {
		return "", err
	}
	if strings.TrimSpace(taskBook) == "" {
		return "", fmt.Errorf("%w: successor task book required", ErrValidation)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "# relay successor: task_id=%s phase=%s attempt=%d\n", c.TaskID, c.Phase, c.Attempt)
	b.WriteString("relay_checkpoint relay_successor_dispatch\n")
	b.WriteString("## 已完成（不要重做）\n")
	writeList(&b, c.Done)
	b.WriteString("## 阻塞\n")
	writeList(&b, c.Blocked)
	b.WriteString("## 下一步\n")
	writeList(&b, c.Next)
	if c.PatchRef != "" {
		fmt.Fprintf(&b, "## 前任 patch 指针\n%s\n", c.PatchRef)
	}
	b.WriteString("## 原任务书\n")
	b.WriteString(taskBook)
	if !strings.HasSuffix(taskBook, "\n") {
		b.WriteString("\n")
	}
	return b.String(), nil
}

func writeList(b *strings.Builder, list []string) {
	if len(list) == 0 {
		b.WriteString("- （无）\n")
		return
	}
	for _, s := range list {
		fmt.Fprintf(b, "- %s\n", s)
	}
}

// RelaySignal is why the predecessor ended (or is about to).
type RelaySignal string

const (
	SignalEnvelopeMissing RelaySignal = "envelope_missing"
	SignalCancelled       RelaySignal = "cancelled"
	SignalTimeout         RelaySignal = "timeout"
	SignalRateLimited     RelaySignal = "rate_limited" // HTTP 429
	SignalQuota           RelaySignal = "quota"
	SignalWall6h          RelaySignal = "wall_6h"
	SignalRunning         RelaySignal = "running"
	SignalDone            RelaySignal = "done"
)

type RelayInput struct {
	TaskID              string
	Attempt             int
	Signal              RelaySignal
	Checkpoint          *Checkpoint
	RoundsWithoutHandle int
	AlternateAccount    bool
	ElapsedMinutes      int // for SignalRunning wall/prewarm judgement
}

type RelayDecision struct {
	Action        string   `json:"action"` // none|prewarm|successor|switch_account_successor|blocked_escalate
	NextAttempt   int      `json:"next_attempt,omitempty"`
	SwitchAccount bool     `json:"switch_account,omitempty"`
	Prewarm       bool     `json:"prewarm,omitempty"`
	Reason        string   `json:"reason"`
	Keywords      []string `json:"keywords,omitempty"`
}

var relayKeywords = []string{"relay_checkpoint", "relay_successor_dispatch"}

// DecideRelay is the single relay judgement shared by dispatcher and keeper.
func DecideRelay(in RelayInput) RelayDecision {
	switch in.Signal {
	case SignalDone:
		return RelayDecision{Action: "none", Reason: "envelope done, no relay"}
	case SignalRunning:
		if in.ElapsedMinutes >= WallMinutes {
			in.Signal = SignalWall6h // fall through to switch-account relay
			break
		}
		if in.ElapsedMinutes >= PrewarmMinutes {
			return RelayDecision{Action: "prewarm", Prewarm: true,
				NextAttempt: in.Attempt + 1,
				Reason:      "approaching 6h wall, pre-dispatch successor warmup",
				Keywords:    []string{"relay_prewarm"}}
		}
		return RelayDecision{Action: "none", Reason: "running within wall"}
	}
	if in.Attempt >= MaxRelayAttempt {
		return RelayDecision{Action: "blocked_escalate",
			Reason: fmt.Sprintf("attempt %d reached cap %d, escalate instead of dispatching again", in.Attempt, MaxRelayAttempt)}
	}
	if in.RoundsWithoutHandle >= MaxRelayAttempt {
		return RelayDecision{Action: "blocked_escalate",
			Reason: "3 rounds without a new handle, escalate"}
	}
	if in.Checkpoint == nil || in.Checkpoint.Validate() != nil {
		return RelayDecision{Action: "blocked_escalate",
			Reason: "checkpoint missing or invalid, never dispatch a blank successor"}
	}
	switch in.Signal {
	case SignalRateLimited, SignalQuota, SignalWall6h:
		if !in.AlternateAccount {
			return RelayDecision{Action: "blocked_escalate",
				Reason: fmt.Sprintf("%s but no alternate account available", in.Signal)}
		}
		return successorDecision(in, true,
			fmt.Sprintf("%s: relay on alternate account, predecessor account cools down", in.Signal))
	case SignalEnvelopeMissing, SignalCancelled, SignalTimeout:
		return successorDecision(in, false,
			fmt.Sprintf("%s: successor continues from checkpoint", in.Signal))
	default:
		return RelayDecision{Action: "blocked_escalate",
			Reason: fmt.Sprintf("unknown relay signal %q", in.Signal)}
	}
}

func successorDecision(in RelayInput, switchAccount bool, reason string) RelayDecision {
	action := "successor"
	if switchAccount {
		action = "switch_account_successor"
	}
	return RelayDecision{Action: action, SwitchAccount: switchAccount,
		NextAttempt: in.Attempt + 1, Reason: reason, Keywords: relayKeywords}
}

// WatchdogInput is one inflight run's liveness evidence. BytesGrowing is
// the dual-snapshot transcript/checkpoint growth signal: growing means
// alive however old the last checkpoint is.
type WatchdogInput struct {
	TaskID           string
	RunID            int64
	Status           string // queued|in_progress|completed|cancelled
	Now              time.Time
	LastCheckpointAt time.Time
	RunStartedAt     time.Time
	Threshold        time.Duration
	BytesGrowing     bool
}

type WatchdogDecision struct {
	Action string `json:"action"` // none|cancel_then_relay|unknown
	Reason string `json:"reason"`
	// RelayAfterCancelConfirm: successor may only dispatch after the
	// cancel is confirmed, otherwise two writers race the same task;
	// cancel failure is UNKNOWN, never a fake relay.
	RelayAfterCancelConfirm bool     `json:"relay_after_cancel_confirm,omitempty"`
	Keywords                []string `json:"keywords,omitempty"`
}

// DecideWatchdog judges zombie runs: inflight, checkpoint stale beyond
// threshold, and no byte growth across snapshots.
func DecideWatchdog(in WatchdogInput) WatchdogDecision {
	if in.Status != "in_progress" {
		return WatchdogDecision{Action: "none", Reason: "run not in progress"}
	}
	if in.BytesGrowing {
		return WatchdogDecision{Action: "none", Reason: "transcript bytes growing, run is alive"}
	}
	last := in.LastCheckpointAt
	if last.IsZero() {
		last = in.RunStartedAt
	}
	if last.IsZero() || in.Now.IsZero() {
		return WatchdogDecision{Action: "unknown", Reason: "missing checkpoint/start timestamp, missing is UNKNOWN not zero"}
	}
	threshold := in.Threshold
	if threshold <= 0 {
		threshold = DefaultWatchdogThreshold
	}
	if in.Now.Sub(last) > threshold {
		return WatchdogDecision{Action: "cancel_then_relay",
			Reason:                  fmt.Sprintf("last checkpoint %s ago exceeds threshold %s with no byte growth", in.Now.Sub(last).Round(time.Second), threshold),
			RelayAfterCancelConfirm: true,
			Keywords:                []string{"relay_watchdog_cancel"}}
	}
	return WatchdogDecision{Action: "none", Reason: "checkpoint within threshold"}
}

// RunnerSample is the executor memory surface reported in the session
// envelope: runner total/available memory, CPU cores, and the session
// process-tree RSS peak (including build/test children).
type RunnerSample struct {
	MemTotalMB       int64 `json:"runner_mem_total_mb,omitempty"`
	MemAvailMB       int64 `json:"runner_mem_avail_mb,omitempty"`
	CPUCores         int   `json:"runner_cpu_cores,omitempty"`
	SessionRSSPeakMB int64 `json:"session_rss_peak_mb,omitempty"`
}

type ParallelLimitResult struct {
	Limit        int     `json:"limit"`
	State        string  `json:"state"` // ok|UNKNOWN
	Reason       string  `json:"reason"`
	SafetyFactor float64 `json:"safety_factor"`
	Samples      int     `json:"samples"`
}

// ParallelLimit derives the single-action parallel session cap:
// floor(runner_available_mb * safety / per_session_rss_peak_mb), capped
// at MaxParallel, at least 1. Insufficient samples stay UNKNOWN.
func ParallelLimit(availMB, peakMB int64, samples int, safety float64) ParallelLimitResult {
	if safety <= 0 {
		safety = DefaultSafetyFactor
	}
	if safety > 1 {
		safety = 1
	}
	r := ParallelLimitResult{State: "UNKNOWN", SafetyFactor: safety, Samples: samples}
	if samples < MinParallelSamples || availMB <= 0 || peakMB <= 0 {
		r.Reason = fmt.Sprintf("insufficient samples (samples=%d avail_mb=%d peak_mb=%d, need >=%d samples)",
			samples, availMB, peakMB, MinParallelSamples)
		return r
	}
	limit := int(math.Floor(float64(availMB) * safety / float64(peakMB)))
	if limit < 1 {
		limit = 1
	}
	if limit > MaxParallel {
		limit = MaxParallel
	}
	r.Limit, r.State = limit, "ok"
	r.Reason = fmt.Sprintf("floor(%d*%.2f/%d)=%d", availMB, safety, peakMB, limit)
	return r
}
