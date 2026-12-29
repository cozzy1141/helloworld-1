package dash

import (
	"os"
	"strings"
)

// DB read cutover switches. The cutover flag is deliberately default OFF.
// There is no calendar gate: flipping applied additionally requires the
// continuous shadow-ledger evidence window (see DBReadCutoverEvidence),
// which is stricter than the retired 2026-12-28 review-date gate and
// cannot be satisfied by waiting or by faking a date.
// BRIDGE_DASH_DB_READ_DISABLED is the rollback escape and always wins
// over the enable flag/env.
const (
	DashDBReadEnableEnv   = "BRIDGE_DASH_DB_READ_ENABLE"
	DashDBReadDisabledEnv = "BRIDGE_DASH_DB_READ_DISABLED"

	// dashDBReadReasonDefaultOff: process never authorised to speak;
	// its marker sync must be a no-op (see syncDBReadAppliedMarker).
	dashDBReadReasonDefaultOff = "default_off"
)

func dashEnvTruthy(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

// DashDBReadCutoverStatus resolves whether the explicit dash DB-read switch
// is armed. It returns the reason so startup logs and acceptance checks can
// distinguish default-off, rollback, and enabled. "enabled" here only arms
// the switch; applied=true additionally requires the continuous-evidence
// gate and a persisted marker (applyDBReadCutoverState).
func DashDBReadCutoverStatus(explicit bool) (bool, string) {
	if dashEnvTruthy(DashDBReadDisabledEnv) {
		return false, "rollback_disabled"
	}
	if !explicit && !dashEnvTruthy(DashDBReadEnableEnv) {
		return false, dashDBReadReasonDefaultOff
	}
	return true, "enabled"
}

func (c *Collector) dashDBReadCutoverEnabled() bool {
	enabled, _ := DashDBReadCutoverStatus(c.cfg.DashDBReadEnable)
	if !enabled {
		return false
	}
	// The read switch is not the flag alone: it requires the persisted
	// applied marker that Refresh only writes after the continuous
	// shadow-evidence gate passed. This keeps the first cutover decision
	// non-circular (the shadow compare runs against the real legacy
	// overview) and makes the marker the authority a rollback can clear.
	path := c.dbReadMarkerPath()
	if path == "" {
		return false
	}
	marker, err := readDBReadAppliedMarker(path)
	if err != nil || !marker.Applied {
		return false
	}
	return true
}

func isDashDBReadDomain(domain string) bool {
	switch domain {
	case "components", "leases", "sessions", "events":
		return true
	default:
		return false
	}
}
