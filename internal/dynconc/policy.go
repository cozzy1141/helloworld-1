package dynconc

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

// Policy is hot-reloadable controller policy persisted in bridge.db. All
// thresholds are configurable; none of them encode a machine lifetime,
// per-machine slot count, or a capacity guess.
type Policy struct {
	Revision int `json:"revision"`

	// User frame. Baseline is a setpoint, not a ceiling.
	Baseline int `json:"baseline"`
	Min      int `json:"min"`
	HardMax  int `json:"hard_max"`
	UserMin  int `json:"user_min"`
	UserMax  int `json:"user_max"`

	// AIMD. Decrease is multiplicative (fast), increase additive (slow).
	AIMDIncrease       int     `json:"aimd_increase"`
	AIMDDecreaseFactor float64 `json:"aimd_decrease_factor"`
	AIMDDecreaseMin    int     `json:"aimd_decrease_min"`
	CooldownS          int     `json:"cooldown_s"`

	// Demand thresholds.
	BacklogHigh  int `json:"backlog_high"`
	BacklogLow   int `json:"backlog_low"`
	P0Priority   int `json:"p0_priority"`
	WaitTimeoutS int `json:"wait_timeout_s"`

	// Resource thresholds. MemHardFloorMB is the user's stop-dispatch line.
	MemHardFloorMB int64   `json:"mem_hard_floor_mb"`
	MemReserveMB   int64   `json:"mem_reserve_mb"`
	MaxLoadPerCPU  float64 `json:"max_load_per_cpu"`

	// Freshness.
	StaleAfterS int `json:"stale_after_s"`
	QueueFreshS int `json:"queue_fresh_s"`

	// Signal thresholds.
	SpawnSuccessFloor float64 `json:"spawn_success_floor"`
	SpawnSuccessRise  float64 `json:"spawn_success_rise"`
	LongStopCeiling   float64 `json:"long_stop_ceiling"`
	LongStopRise      float64 `json:"long_stop_rise"`
	OOMDecrease       bool    `json:"oom_decrease"`
	Model429Decrease  bool    `json:"model_429_decrease"`

	// Logical pools. Canary is a hard reserve that is never lent out.
	CanaryReserve int `json:"canary_reserve"`
	BacktestShare int `json:"backtest_share"`

	// Model channel limits are external contract limits, not bridge invented
	// caps: subq is the provider's official 10, DS2 is the deployment's hard 2.
	SubqLimit int `json:"subq_limit"`
	DS2Limit  int `json:"ds2_limit"`

	// QueueTruth selects the ready source: auto|on|off. auto trusts the queue
	// only when it is fresh or has rows; an empty stale DB falls through.
	QueueTruth string `json:"queue_truth"`

	// Escape returns to the fixed 13 setpoint and ignores metrics.
	Escape bool `json:"escape"`
	// Shadow records decisions without applying them.
	Shadow bool `json:"shadow"`
}

// DefaultPolicy is the v1 controller policy: 13 baseline inside the user's
// 8..18 frame, AIMD 1 up / 25% down, 120s breaker, 100MB hard memory floor.
func DefaultPolicy() Policy {
	return Policy{
		Revision: 1,
		Baseline: 13, Min: 8, HardMax: 18, UserMin: 8, UserMax: 18,
		AIMDIncrease: 1, AIMDDecreaseFactor: 0.25, AIMDDecreaseMin: 2, CooldownS: 120,
		BacklogHigh: 4, BacklogLow: 0, P0Priority: 1000, WaitTimeoutS: 600,
		MemHardFloorMB: 100, MemReserveMB: 768, MaxLoadPerCPU: 1.0,
		StaleAfterS: 45, QueueFreshS: 600,
		SpawnSuccessFloor: 0.70, SpawnSuccessRise: 0.20,
		LongStopCeiling: 0.50, LongStopRise: 0.20,
		OOMDecrease: true, Model429Decrease: true,
		CanaryReserve: 1, BacktestShare: 2,
		SubqLimit: 10, DS2Limit: 2,
		QueueTruth: "auto", Shadow: true,
	}
}

// Normalize fills zero fields from defaults and clamps the policy into the
// user's hard frame. It never raises HardMax above 18: exceeding 18 needs a
// new explicit user order, which is represented by changing policy on purpose.
func (p Policy) Normalize() Policy {
	d := DefaultPolicy()
	if p.Baseline <= 0 {
		p.Baseline = d.Baseline
	}
	if p.Min <= 0 {
		p.Min = d.Min
	}
	if p.HardMax <= 0 {
		p.HardMax = d.HardMax
	}
	if p.UserMin <= 0 {
		p.UserMin = d.UserMin
	}
	if p.UserMax <= 0 {
		p.UserMax = d.UserMax
	}
	if p.AIMDIncrease <= 0 {
		p.AIMDIncrease = d.AIMDIncrease
	}
	if p.AIMDDecreaseFactor <= 0 || p.AIMDDecreaseFactor >= 1 {
		p.AIMDDecreaseFactor = d.AIMDDecreaseFactor
	}
	if p.AIMDDecreaseMin <= 0 {
		p.AIMDDecreaseMin = d.AIMDDecreaseMin
	}
	if p.CooldownS <= 0 {
		p.CooldownS = d.CooldownS
	}
	if p.BacklogHigh <= 0 {
		p.BacklogHigh = d.BacklogHigh
	}
	if p.BacklogLow < 0 {
		p.BacklogLow = d.BacklogLow
	}
	if p.P0Priority <= 0 {
		p.P0Priority = d.P0Priority
	}
	if p.WaitTimeoutS <= 0 {
		p.WaitTimeoutS = d.WaitTimeoutS
	}
	if p.MemHardFloorMB <= 0 {
		p.MemHardFloorMB = d.MemHardFloorMB
	}
	if p.MemReserveMB <= 0 {
		p.MemReserveMB = d.MemReserveMB
	}
	if p.MaxLoadPerCPU <= 0 {
		p.MaxLoadPerCPU = d.MaxLoadPerCPU
	}
	if p.StaleAfterS <= 0 {
		p.StaleAfterS = d.StaleAfterS
	}
	if p.QueueFreshS <= 0 {
		p.QueueFreshS = d.QueueFreshS
	}
	if p.SpawnSuccessFloor <= 0 || p.SpawnSuccessFloor > 1 {
		p.SpawnSuccessFloor = d.SpawnSuccessFloor
	}
	if p.SpawnSuccessRise <= 0 {
		p.SpawnSuccessRise = d.SpawnSuccessRise
	}
	if p.LongStopCeiling <= 0 || p.LongStopCeiling > 1 {
		p.LongStopCeiling = d.LongStopCeiling
	}
	if p.LongStopRise <= 0 {
		p.LongStopRise = d.LongStopRise
	}
	if p.CanaryReserve < 0 {
		p.CanaryReserve = d.CanaryReserve
	}
	if p.BacktestShare < 0 {
		p.BacktestShare = d.BacktestShare
	}
	if p.SubqLimit <= 0 {
		p.SubqLimit = d.SubqLimit
	}
	if p.DS2Limit <= 0 {
		p.DS2Limit = d.DS2Limit
	}
	switch strings.ToLower(strings.TrimSpace(p.QueueTruth)) {
	case "on", "off", "auto":
		p.QueueTruth = strings.ToLower(strings.TrimSpace(p.QueueTruth))
	default:
		p.QueueTruth = d.QueueTruth
	}
	// The user frame is the outer authority: [8,18].
	if p.UserMin < 8 {
		p.UserMin = 8
	}
	if p.UserMax > 18 {
		p.UserMax = 18
	}
	if p.UserMax < p.UserMin {
		p.UserMax = p.UserMin
	}
	if p.Min < p.UserMin {
		p.Min = p.UserMin
	}
	if p.HardMax > p.UserMax {
		p.HardMax = p.UserMax
	}
	if p.HardMax < p.Min {
		p.HardMax = p.Min
	}
	p.Baseline = clampInt(p.Baseline, p.Min, p.HardMax)
	if p.Revision <= 0 {
		p.Revision = 1
	}
	return p
}

// Lower returns the effective lower bound for clamping.
func (p Policy) Lower() int { return maxInt(p.Min, p.UserMin) }

// Upper returns the effective upper bound for clamping.
func (p Policy) Upper() int { return minInt(p.HardMax, p.UserMax) }

// EscapeTarget is the fixed safe setpoint used by the escape switch.
const EscapeTarget = 13

// Clamp puts v into the user frame and the configured policy bounds.
func (p Policy) Clamp(v int) int { return clampInt(v, p.Lower(), p.Upper()) }

// ParsePolicyJSON decodes a policy document over the defaults.
func ParsePolicyJSON(raw []byte) (Policy, error) {
	p := DefaultPolicy()
	if len(strings.TrimSpace(string(raw))) == 0 {
		return p.Normalize(), nil
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return Policy{}, fmt.Errorf("dynconc: decode policy: %w", err)
	}
	p = p.Normalize()
	if !p.Shadow {
		return Policy{}, fmt.Errorf("dynconc: enforce mode is not implemented; shadow must remain true")
	}
	return p, nil
}

// ApplySettings updates dotted key=value settings ("escape=true",
// "backlog_high=6") and returns the normalized policy. Unknown keys are an
// error so a typo cannot silently leave a threshold unchanged.
func (p Policy) ApplySettings(settings []string) (Policy, error) {
	p = p.Normalize()
	for _, raw := range settings {
		k, v, ok := strings.Cut(raw, "=")
		if !ok {
			return Policy{}, fmt.Errorf("dynconc: setting %q must be key=value", raw)
		}
		k = strings.ToLower(strings.TrimSpace(k))
		v = strings.TrimSpace(v)
		if err := p.set(k, v); err != nil {
			return Policy{}, err
		}
	}
	return p.Normalize(), nil
}

func (p *Policy) set(key, val string) error {
	intVal := func(dst *int) error {
		n, err := strconv.Atoi(val)
		if err != nil {
			return fmt.Errorf("dynconc: %s=%q is not an integer", key, val)
		}
		*dst = n
		return nil
	}
	int64Val := func(dst *int64) error {
		n, err := strconv.ParseInt(val, 10, 64)
		if err != nil {
			return fmt.Errorf("dynconc: %s=%q is not an integer", key, val)
		}
		*dst = n
		return nil
	}
	floatVal := func(dst *float64) error {
		f, err := strconv.ParseFloat(val, 64)
		if err != nil {
			return fmt.Errorf("dynconc: %s=%q is not a number", key, val)
		}
		*dst = f
		return nil
	}
	boolVal := func(dst *bool) error {
		b, err := strconv.ParseBool(val)
		if err != nil {
			return fmt.Errorf("dynconc: %s=%q is not a bool", key, val)
		}
		*dst = b
		return nil
	}
	switch key {
	case "revision":
		return intVal(&p.Revision)
	case "baseline":
		return intVal(&p.Baseline)
	case "min":
		return intVal(&p.Min)
	case "hard_max", "hardmax":
		return intVal(&p.HardMax)
	case "user_min":
		return intVal(&p.UserMin)
	case "user_max":
		return intVal(&p.UserMax)
	case "aimd_increase":
		return intVal(&p.AIMDIncrease)
	case "aimd_decrease_factor":
		return floatVal(&p.AIMDDecreaseFactor)
	case "aimd_decrease_min":
		return intVal(&p.AIMDDecreaseMin)
	case "cooldown_s":
		return intVal(&p.CooldownS)
	case "backlog_high":
		return intVal(&p.BacklogHigh)
	case "backlog_low":
		return intVal(&p.BacklogLow)
	case "p0_priority":
		return intVal(&p.P0Priority)
	case "wait_timeout_s":
		return intVal(&p.WaitTimeoutS)
	case "mem_hard_floor_mb":
		return int64Val(&p.MemHardFloorMB)
	case "mem_reserve_mb":
		return int64Val(&p.MemReserveMB)
	case "max_load_per_cpu":
		return floatVal(&p.MaxLoadPerCPU)
	case "stale_after_s":
		return intVal(&p.StaleAfterS)
	case "queue_fresh_s":
		return intVal(&p.QueueFreshS)
	case "spawn_success_floor":
		return floatVal(&p.SpawnSuccessFloor)
	case "spawn_success_rise":
		return floatVal(&p.SpawnSuccessRise)
	case "long_stop_ceiling":
		return floatVal(&p.LongStopCeiling)
	case "long_stop_rise":
		return floatVal(&p.LongStopRise)
	case "oom_decrease":
		return boolVal(&p.OOMDecrease)
	case "model_429_decrease":
		return boolVal(&p.Model429Decrease)
	case "canary_reserve":
		return intVal(&p.CanaryReserve)
	case "backtest_share":
		return intVal(&p.BacktestShare)
	case "subq_limit":
		return intVal(&p.SubqLimit)
	case "ds2_limit":
		return intVal(&p.DS2Limit)
	case "queue_truth":
		p.QueueTruth = val
		return nil
	case "escape":
		return boolVal(&p.Escape)
	case "shadow":
		b, err := strconv.ParseBool(val)
		if err != nil {
			return fmt.Errorf("dynconc: shadow=%q is not a bool", val)
		}
		if !b {
			return fmt.Errorf("dynconc: enforce mode is not implemented; shadow must remain true")
		}
		p.Shadow = true
		return nil
	default:
		return fmt.Errorf("dynconc: unknown policy key %q", key)
	}
}

func clampInt(v, lo, hi int) int {
	if hi < lo {
		hi = lo
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
