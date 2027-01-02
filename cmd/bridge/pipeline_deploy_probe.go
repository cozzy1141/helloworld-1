package main

import (
	"fmt"

	"github.com/stickland1101/bridge/internal/pipelinedeploy"
)

// pipelineDeployProbeReport is the production caller for deployagent
// (pipeline scheme C): a synthetic claim ticket through Decide,
// proving noop/deploy/rollback keywords without touching containers.
func pipelineDeployProbeReport() string {
	const prev = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const next = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	tk, err := pipelinedeploy.ParseClaimTicket([]byte(
		`{"row_id":"pipeline-push-merge-deploy","trunk":"feature-bridge",` +
			`"digest":"` + next + `","previous_digest":"` + prev + `",` +
			`"dash_env_file":"/home/collin/.config/bridge/dash.env",` +
			`"canary_checks":["healthz","dash","true_row"]}`))
	if err != nil {
		return "pipeline-deploy-probe error=" + err.Error()
	}
	ok := pipelinedeploy.Decide(tk, prev, pipelinedeploy.Canary{
		Healthz: true, Dash: true, TrueRow: true, Digest: next})
	noop := pipelinedeploy.Decide(tk, next, pipelinedeploy.Canary{})
	rb := pipelinedeploy.Decide(tk, prev, pipelinedeploy.Canary{Digest: next})
	return fmt.Sprintf("pipeline-deploy-probe deploy=%s noop=%s rollback=%s status=%q",
		ok.Keyword, noop.Keyword, rb.Keyword, pipelinedeploy.StatusLine(nil))
}
