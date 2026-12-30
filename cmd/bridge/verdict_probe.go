package main

import (
	"fmt"

	"github.com/stickland1101/bridge/internal/kernel"
	"github.com/stickland1101/bridge/internal/verdict"
)

// verdictProbeReport is the production caller for kernel.JudgeClaim
// (decouple-4): verdict.Sign is the single judging entry, fingerprint
// is the round handle. Report-only claims never sign deliverable;
// L2+L3 handles do. Output is the L2 true-row surface for
// `bridge flag-audit verdict-probe` on the deployed binary.
func verdictProbeReport() string {
	_, rep := kernel.JudgeClaim(kernel.Item{ID: "verdict-probe"},
		verdict.Claim{ClaimedDone: true, Handles: []verdict.Handle{
			{Kind: verdict.KindReport, ID: "report"},
		}})
	_, full := kernel.JudgeClaim(kernel.Item{ID: "verdict-probe"},
		verdict.Claim{ClaimedDone: true, Handles: []verdict.Handle{
			{Kind: verdict.KindTrueRowL2, ID: "l2"},
			{Kind: verdict.KindChainL3, ID: "l3"},
		}})
	fp := full.Fingerprint
	if len(fp) > 12 {
		fp = fp[:12]
	}
	return fmt.Sprintf("verdict-probe state=%s report_state=%s fingerprint=%s judgeclaim=kernel",
		full.State, rep.State, fp)
}
