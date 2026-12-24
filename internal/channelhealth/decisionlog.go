package channelhealth

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
)

// DecisionLogRecord is one true row of router consumption of channel-health
// state: which channel/backend was decided, its classification, the action
// taken (allow | deny | shadow_would_deny | summary) and why. This is the
// queryable evidence for the shadow-exit criterion "router 真消费 +
// decision log 真行" (PLAN §2.2, exit 2026-12-24 18:00). It never carries
// credential values.
type DecisionLogRecord struct {
	GeneratedAtMS  int64  `json:"generated_at_ms"`
	Channel        string `json:"channel,omitempty"`
	Backend        string `json:"backend,omitempty"`
	Classification string `json:"classification,omitempty"`
	ErrorClass     string `json:"error_class,omitempty"`
	Action         string `json:"action"`
	Reason         string `json:"reason,omitempty"`
	Mode           string `json:"mode,omitempty"` // enforce | shadow
	CutoverAtMS    int64  `json:"cutover_at_ms,omitempty"`
	Checked        int    `json:"checked,omitempty"`
	WouldDeny      int    `json:"would_deny,omitempty"`
	Denied         int    `json:"denied,omitempty"`
}

// DefaultDecisionLogName is the decision-log file placed next to the
// channel-health state file when no explicit path is configured.
const DefaultDecisionLogName = "channel-health-decisions.jsonl"

// AppendDecisionLog appends one JSONL true row under the same adjacent-file
// flock used for channel-health state. The log is created 0600; a crash-left
// half line is isolated before appending so rows never merge.
func AppendDecisionLog(path string, rec DecisionLogRecord) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return fmt.Errorf("channel-health decision log path empty")
	}
	if strings.TrimSpace(rec.Action) == "" {
		return fmt.Errorf("channel-health decision log action empty")
	}
	line, err := json.Marshal(rec)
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
