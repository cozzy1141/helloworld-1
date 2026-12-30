package main

import "github.com/stickland1101/bridge/internal/unicomgate"

// unicomEnableVerdict is the production caller for the unicom enable gate;
// audit line carries the true-row keyword unicom_enable_ok.
func unicomEnableVerdict(p unicomgate.Probe) string {
	return unicomgate.AuditLine(unicomgate.JudgeUnicomEnable(p))
}
