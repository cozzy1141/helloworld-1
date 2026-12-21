package main

// Same-cause counting for migration exhaustion.
//
// A single migration_exhausted is expected noise during a pool collapse; four
// sessions failing for the same cause in one window is an incident. Count
// occurrences per canonical (code, subject) cause in a small shared state file
// and emit MIGRATE-SAME-CAUSE-ALERT once the configured threshold is crossed.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/dispatch"
	"github.com/stickland1101/bridge/internal/fslock"
)

const (
	defaultMigrationAlertWindow    = 15 * time.Minute
	defaultMigrationAlertThreshold = 3
)

type migrationCauseRecord struct {
	Count   int    `json:"count"`
	FirstMS int64  `json:"first_ms"`
	LastMS  int64  `json:"last_ms"`
	Code    string `json:"code"`
	Subject string `json:"subject"`
	Reason  string `json:"reason"`
	Trace   string `json:"trace,omitempty"`
	Alerted bool   `json:"alerted,omitempty"`
}

type migrationAlertState struct {
	Version int                             `json:"version"`
	Causes  map[string]migrationCauseRecord `json:"causes"`
}

type migrationSameCauseResult struct {
	Cause     string
	Count     int
	Alerted   bool
	Window    time.Duration
	Threshold int
	FirstAt   time.Time
	LastAt    time.Time
}

func migrationAlertWindow() time.Duration {
	v := strings.TrimSpace(os.Getenv("BRIDGE_MIGRATION_ALERT_WINDOW"))
	if v == "" {
		return defaultMigrationAlertWindow
	}
	if envOff(v) {
		return 0
	}
	if d, err := time.ParseDuration(v); err == nil {
		if d <= 0 {
			return 0
		}
		return d
	}
	return defaultMigrationAlertWindow
}

func migrationAlertThreshold() int {
	v := strings.TrimSpace(os.Getenv("BRIDGE_MIGRATION_ALERT_THRESHOLD"))
	if v == "" {
		return defaultMigrationAlertThreshold
	}
	if envOff(v) {
		return 0
	}
	if n, err := strconv.Atoi(v); err == nil {
		if n <= 0 {
			return 0
		}
		return n
	}
	return defaultMigrationAlertThreshold
}

func migrationAlertStatePath() string {
	return filepath.Join(dispatch.DefaultStateDir(), "migration-alerts.json")
}

func sanitizeAlertLabel(s string) string {
	s = strings.TrimSpace(strings.ToLower(s))
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '-', r == '_', r == '.':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), "_.-")
	if out == "" {
		return "unknown"
	}
	if len(out) > 80 {
		out = out[:80]
	}
	return out
}

// migrationSameCauseKey collapses backend-specific reason text to the stable
// incident key. The incident reported as "migration_exhausted backend=colab-f"
// must count together across traces/sessions even when the full reason text
// contains changing lease lists or timings.
func migrationSameCauseKey(code, reason, backend string) (key, subject string) {
	code = strings.TrimSpace(code)
	if code == "" {
		code = "migration_exhausted"
	}
	subject = strings.TrimSpace(backend)
	if subject == "" || subject == "-" {
		s := strings.TrimSpace(reason)
		for _, prefix := range []string{
			"no_alternative_lease:", "migration_cooldown:",
			"repo_probe_transient:", "budget_exhausted:",
		} {
			if strings.HasPrefix(strings.ToLower(s), prefix) {
				s = strings.TrimSpace(s[len(prefix):])
				break
			}
		}
		if i := strings.IndexAny(s, ": \t"); i > 0 {
			s = s[:i]
		}
		subject = s
	}
	subject = sanitizeAlertLabel(subject)
	return code + "|" + subject, subject
}

func readMigrationAlertState(path string) migrationAlertState {
	st := migrationAlertState{Version: 1, Causes: map[string]migrationCauseRecord{}}
	raw, err := os.ReadFile(path)
	if err != nil {
		return st
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		return migrationAlertState{Version: 1, Causes: map[string]migrationCauseRecord{}}
	}
	if st.Causes == nil {
		st.Causes = map[string]migrationCauseRecord{}
	}
	return st
}

func writeMigrationAlertState(path string, st migrationAlertState) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	raw, err := json.Marshal(st)
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp.%d", path, os.Getpid())
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func noteMigrationSameCauseAt(code, reason, backend, trace string, now time.Time) migrationSameCauseResult {
	window := migrationAlertWindow()
	threshold := migrationAlertThreshold()
	key, subject := migrationSameCauseKey(code, reason, backend)
	res := migrationSameCauseResult{Cause: key, Window: window, Threshold: threshold}
	if window <= 0 || threshold <= 0 {
		return res
	}
	path := migrationAlertStatePath()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return res
	}
	lf, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return res
	}
	defer lf.Close()
	if err := fslock.Lock(lf, true); err != nil {
		return res
	}
	defer fslock.Unlock(lf)

	st := readMigrationAlertState(path)
	nowMS := now.UnixMilli()
	rec, ok := st.Causes[key]
	if !ok || rec.LastMS == 0 || now.Sub(time.UnixMilli(rec.LastMS)) > window {
		rec = migrationCauseRecord{FirstMS: nowMS, Code: strings.TrimSpace(code), Subject: subject}
	}
	rec.Count++
	rec.LastMS = nowMS
	rec.Reason = clipRunes(strings.TrimSpace(reason), 300)
	if strings.TrimSpace(trace) != "" {
		rec.Trace = strings.TrimSpace(trace)
	}
	if rec.Count >= threshold && (rec.Count == threshold || rec.Count%threshold == 0) {
		res.Alerted = true
		rec.Alerted = true
	} else if rec.Alerted {
		res.Alerted = true // already above threshold: keep signalling open alert
	}
	st.Causes[key] = rec
	// Bound the file: drop causes whose window expired long ago.
	cutoff := now.Add(-2 * window)
	for k, r := range st.Causes {
		if k != key && time.UnixMilli(r.LastMS).Before(cutoff) {
			delete(st.Causes, k)
		}
	}
	if err := writeMigrationAlertState(path, st); err != nil {
		return res
	}
	res.Count = rec.Count
	res.FirstAt = time.UnixMilli(rec.FirstMS)
	res.LastAt = time.UnixMilli(rec.LastMS)
	return res
}

func (r *acpRunner) noteMigrationSameCause(code, reason, backend, source string) migrationSameCauseResult {
	now := time.Now()
	if r != nil {
		now = r.migrationNow()
	}
	trace := ""
	if r != nil && r.cfg != nil {
		trace = r.cfg.trace
	}
	res := noteMigrationSameCauseAt(code, reason, backend, trace, now)
	if res.Count == 0 {
		return res
	}
	if !res.Alerted {
		return res
	}
	if r != nil {
		r.logf("MIGRATE-SAME-CAUSE-ALERT trace=%s cause=%s code=%s backend=%s count=%d window=%s threshold=%d first=%s last=%s reason=%s",
			r.cfg.trace, res.Cause, code, backend, res.Count, res.Window, res.Threshold,
			res.FirstAt.Format(time.RFC3339), res.LastAt.Format(time.RFC3339), clipRunes(reason, 300))
		if r.cfg != nil && r.cfg.tasksPath != "" {
			r.migrateEvent("same-cause-alert", source, backend, res.LastAt.Sub(res.FirstAt),
				fmt.Sprintf("cause=%s code=%s count=%d window=%s threshold=%d reason=%s",
					res.Cause, code, res.Count, res.Window, res.Threshold, clipRunes(reason, 300)), true)
		}
	}
	return res
}
