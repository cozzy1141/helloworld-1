package channelhealth

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"
)

// Shadow decision logging is observational only. It records what the
// classification layer would do across the temporary-member transfer chain
// (TEMP_MODEL -> subq -> STABLE_MODEL) without changing routing, breaker state,
// the configured chain, or the STABLE_MODEL binding.
//
// The real failover order stays config-driven and is still decided by Decide.
// This view exists so operators can see classification transfers before a
// behavior change is enabled. It always carries a bounded cutover exit.

const (
	// DefaultShadowMax is the default shadow observation window.
	DefaultShadowMax = 24 * time.Hour
	// HardMaxShadowWindow is the non-negotiable shadow ceiling.
	HardMaxShadowWindow = 24 * time.Hour
)

// ShadowMember is one channel's classification snapshot in the shadow chain.
type ShadowMember struct {
	ID                  string         `json:"id"`
	Present             bool           `json:"present"`
	State               CircuitState   `json:"state"`
	Classification      Classification `json:"classification"`
	ConsecutiveFailures int            `json:"consecutive_failures"`
	TransferAfter       int            `json:"transfer_after"`
	CountBreaker        bool           `json:"count_breaker"`
	MaxAttempts         int            `json:"max_attempts"`
	Healthy             bool           `json:"healthy"`
	Reason              string         `json:"reason,omitempty"`
	ObservedPass        bool           `json:"observed_pass"`
	Quota               int            `json:"quota"`
}

// ShadowTransfer is one would-be edge between adjacent shadow members.
type ShadowTransfer struct {
	From               string         `json:"from"`
	To                 string         `json:"to"`
	FromClassification Classification `json:"from_classification"`
	WouldTransfer      bool           `json:"would_transfer"`
	Reason             string         `json:"reason,omitempty"`
}

// ShadowDecision is the logged shadow view. Shadow is always true and Applied
// is always false: no caller may treat this record as an executed decision.
type ShadowDecision struct {
	GeneratedAtMS      int64            `json:"generated_at_ms"`
	CutoverExitAtMS    int64            `json:"cutover_exit_at_ms"`
	CutoverMaxMS       int64            `json:"cutover_max_ms"`
	CutoverOverdue     bool             `json:"cutover_overdue"`
	Class              TaskClass        `json:"class"`
	Chain              []string         `json:"chain"`
	Members            []ShadowMember   `json:"members"`
	Transfers          []ShadowTransfer `json:"transfers"`
	Selected           string           `json:"selected,omitempty"`
	StableModelBinding string           `json:"stable_model_binding,omitempty"`
	Shadow             bool             `json:"shadow"`
	Applied            bool             `json:"applied"`
}

// ShadowChainIDs returns the fixed diagnostic transfer chain for the temporary
// member layer: temporary member, then subq, then STABLE_MODEL.
func ShadowChainIDs() []string {
	return []string{TempModelID, "subq", StableModelID}
}

// ShadowCutoverExitMS returns the fixed shadow exit. firstMS anchors the run; a
// zero firstMS anchors at now. The result is always within max of now.
func ShadowCutoverExitMS(firstMS, nowMS int64, max time.Duration) int64 {
	if max <= 0 || max > HardMaxShadowWindow {
		max = HardMaxShadowWindow
	}
	if firstMS <= 0 {
		firstMS = nowMS
	}
	exit := firstMS + max.Milliseconds()
	if ceiling := nowMS + max.Milliseconds(); exit > ceiling {
		exit = ceiling
	}
	return exit
}

// ShadowOverdue reports whether a shadow run that started at firstMS reached
// its bounded exit and must cut over or stop.
func ShadowOverdue(firstMS, nowMS int64, max time.Duration) bool {
	if firstMS <= 0 {
		return false
	}
	if max <= 0 || max > HardMaxShadowWindow {
		max = HardMaxShadowWindow
	}
	return nowMS >= firstMS+max.Milliseconds()
}

// BuildShadowDecision uses a fresh anchor and the default 24h exit.
func BuildShadowDecision(cfg *Config, st *StateFile, class TaskClass, now time.Time, lookup func(string) (string, bool)) ShadowDecision {
	return BuildShadowDecisionAt(cfg, st, class, now, 0, DefaultShadowMax, lookup)
}

// BuildShadowDecisionAt walks ShadowChainIDs and records each member's stored
// classification plus the would-be transfer edge to the next member. It is
// pure: it never writes state, probes a channel, or rewrites a binding.
// firstMS is the shadow run anchor recovered from the log; max is clamped.
func BuildShadowDecisionAt(cfg *Config, st *StateFile, class TaskClass, now time.Time, firstMS int64, max time.Duration, lookup func(string) (string, bool)) ShadowDecision {
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	if max <= 0 || max > HardMaxShadowWindow {
		max = HardMaxShadowWindow
	}
	if lookup == nil {
		lookup = os.LookupEnv
	}
	if st == nil {
		st = newState()
	}
	nowMs := nowMS(now)
	d := ShadowDecision{
		GeneratedAtMS:   nowMs,
		CutoverExitAtMS: ShadowCutoverExitMS(firstMS, nowMs, max),
		CutoverMaxMS:    max.Milliseconds(),
		CutoverOverdue:  ShadowOverdue(firstMS, nowMs, max),
		Class:           class,
		Chain:           ShadowChainIDs(),
		Shadow:          true,
		Applied:         false,
	}
	if cfg != nil {
		d.StableModelBinding = UsagePolicyFor(cfg).StableModelRef
	}
	byID := map[string]Channel{}
	if cfg != nil {
		for _, ch := range cfg.Channels {
			byID[ch.ID] = ch
		}
	}
	for _, id := range d.Chain {
		m := ShadowMember{
			ID: id, State: CircuitNoData, Classification: ClassNoData,
			MaxAttempts: 1, Reason: "unknown_channel",
		}
		if ch, ok := byID[id]; ok {
			m.Present = true
			m.Reason = ""
			cst := st.Channels[id]
			if cst != nil {
				m.State = cst.State
				if m.State == "" {
					m.State = CircuitNoData
				}
				m.Classification = cst.Classification
				if m.Classification == "" {
					m.Classification = ClassNoData
				}
				m.ConsecutiveFailures = cst.ConsecutiveFailures
				m.ObservedPass = cst.ObservedPass
				m.Quota = cst.Quota
				m.TransferAfter = TransferAfterForClassification(m.Classification)
				m.CountBreaker = CountsBreakerForClassification(m.Classification)
				m.MaxAttempts = MaxAttemptsForClassification(m.Classification)
			}
			if cfg != nil {
				m.Healthy, m.Reason = HealthyForDecision(ch, cst, cfg, now, lookup)
			}
		}
		d.Members = append(d.Members, m)
		if m.Healthy && d.Selected == "" {
			d.Selected = id
		}
	}
	for i := 0; i+1 < len(d.Members); i++ {
		from, to := d.Members[i], d.Members[i+1]
		tr := ShadowTransfer{
			From: from.ID, To: to.ID,
			FromClassification: from.Classification,
			WouldTransfer:      !from.Healthy,
		}
		if tr.WouldTransfer {
			tr.Reason = from.Reason
			if tr.Reason == "" {
				tr.Reason = fmt.Sprintf("%s:%s", from.State, from.Classification)
			}
		} else {
			tr.Reason = "healthy_hold"
		}
		d.Transfers = append(d.Transfers, tr)
	}
	return d
}

// AppendShadowDecisionLog appends one JSON line under the same adjacent-file
// flock used for channel-health state. The log is created 0600 and contains no
// credential values. A record whose exit is more than 24h away is refused.
func AppendShadowDecisionLog(path string, d ShadowDecision) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return fmt.Errorf("channel-health shadow log path empty")
	}
	d.Shadow, d.Applied = true, false
	if d.CutoverExitAtMS-d.GeneratedAtMS > HardMaxShadowWindow.Milliseconds() {
		return fmt.Errorf("channel-health shadow cutover exit exceeds 24h")
	}
	if d.Chain == nil {
		d.Chain = ShadowChainIDs()
	}
	line, err := json.Marshal(d)
	if err != nil {
		return err
	}
	line = append(line, '\n')
	return withStateLock(path, func() error {
		f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_RDWR, 0o600)
		if err != nil {
			return err
		}
		defer f.Close()
		// A crash can leave a half-written trailing line. Isolate it before
		// appending so the new record is never merged into a partial row.
		if fi, err := f.Stat(); err == nil && fi.Size() > 0 {
			var last [1]byte
			if _, err := f.ReadAt(last[:], fi.Size()-1); err == nil && last[0] != '\n' {
				if _, err := f.Write([]byte("\n")); err != nil {
					return err
				}
			}
		}
		if _, err := f.Write(line); err != nil {
			return err
		}
		if err := f.Sync(); err != nil {
			return err
		}
		return os.Chmod(path, 0o600)
	})
}

// ReadShadowStartMS reads only the first JSONL record to recover the shadow
// anchor after a restart. A missing/empty log returns 0.
func ReadShadowStartMS(path string) int64 {
	f, err := os.Open(strings.TrimSpace(path))
	if err != nil {
		return 0
	}
	defer f.Close()
	dec := json.NewDecoder(f)
	var first struct {
		GeneratedAtMS int64 `json:"generated_at_ms"`
	}
	if err := dec.Decode(&first); err != nil {
		return 0
	}
	return first.GeneratedAtMS
}
