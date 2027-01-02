// Package pipelinedeploy is the decision core of the pull-type deploy
// agent (pipeline scheme C): it parses a claim ticket fetched from
// broker/v1/data (no secret in the ticket), decides noop / deploy /
// rollback / unknown from the current digest and canary results, and
// emits pipeline_stage events for the persistent evidence surface.
package pipelinedeploy

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

type Action string

const (
	ActionNoop     Action = "noop"
	ActionDeploy   Action = "deploy"
	ActionRollback Action = "rollback"
	ActionUnknown  Action = "unknown"
)

// ClaimTicket is written by keeper after build; the deploy agent on
// the new server polls it and pulls the digest locally.
type ClaimTicket struct {
	RowID          string   `json:"row_id"`
	Trunk          string   `json:"trunk"`
	SHA            string   `json:"sha"`
	Image          string   `json:"image"`
	Digest         string   `json:"digest"`
	PreviousDigest string   `json:"previous_digest"`
	Components     []string `json:"components"`
	DashEnvFile    string   `json:"dash_env_file"`
	CanaryChecks   []string `json:"canary_checks"`
}

// Canary is the three-check result after a digest-pinned deploy.
type Canary struct {
	Healthz bool
	Dash    bool
	TrueRow bool
	Digest  string // digest actually running when checked
}

// StageEvent is one pipeline_stage transition for gate_events.
type StageEvent struct {
	Stage      string
	Transition string
	Verdict    string
	Keyword    string
}

type Decision struct {
	Action       Action
	Keyword      string
	TargetDigest string
	Reason       string
	Events       []StageEvent
}

var digestRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

var secretKeys = []string{"secret", "token", "password", "ssh_key", "private_key", "credential"}

// ParseClaimTicket rejects non-digest pins (latest/tag) and any
// secret-bearing field: deployment credentials never ride the ticket.
func ParseClaimTicket(raw []byte) (ClaimTicket, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return ClaimTicket{}, err
	}
	for k := range fields {
		lk := strings.ToLower(k)
		for _, s := range secretKeys {
			if strings.Contains(lk, s) {
				return ClaimTicket{}, fmt.Errorf("claim ticket carries secret field %q", k)
			}
		}
	}
	var tk ClaimTicket
	if err := json.Unmarshal(raw, &tk); err != nil {
		return ClaimTicket{}, err
	}
	if !digestRe.MatchString(tk.Digest) {
		return ClaimTicket{}, fmt.Errorf("digest %q is not sha256 pin", tk.Digest)
	}
	if tk.PreviousDigest != "" && !digestRe.MatchString(tk.PreviousDigest) {
		return ClaimTicket{}, fmt.Errorf("previous_digest %q is not sha256 pin", tk.PreviousDigest)
	}
	return tk, nil
}

// Decide is pure: same digest is a noop, canary three checks plus
// digest alignment deploy, any canary failure rolls back to the
// previous digest, missing evidence is unknown (never fake deploy).
func Decide(tk ClaimTicket, currentDigest string, c Canary) Decision {
	if currentDigest == tk.Digest {
		return Decision{Action: ActionNoop, Keyword: "pipeline_noop",
			TargetDigest: tk.Digest, Reason: "digest already deployed",
			Events: []StageEvent{event("deploy", "noop", "pass", "pipeline_noop")}}
	}
	if currentDigest == "" || c.Digest == "" {
		return Decision{Action: ActionUnknown, Keyword: "pipeline_unknown",
			Reason: "missing current or canary digest evidence",
			Events: []StageEvent{event("deploy", "unknown", "unknown", "pipeline_unknown")}}
	}
	if c.Healthz && c.Dash && c.TrueRow && c.Digest == tk.Digest {
		return Decision{Action: ActionDeploy, Keyword: "pipeline_deploy_ok",
			TargetDigest: tk.Digest, Reason: "canary three checks pass",
			Events: []StageEvent{
				event("deploy", "pull_digest", "pass", ""),
				event("canary", "three_checks", "pass", ""),
				event("deploy", "done", "pass", "pipeline_deploy_ok")}}
	}
	return Decision{Action: ActionRollback, Keyword: "pipeline_rollback",
		TargetDigest: tk.PreviousDigest, Reason: "canary failed or digest mismatch",
		Events: []StageEvent{
			event("canary", "three_checks", "fail", ""),
			event("deploy", "rollback", "fail", "pipeline_rollback")}}
}

// StatusLine is the dash-facing line: empty is a neutral state,
// failure names the stage and keyword (S6/S8).
func StatusLine(d *Decision) string {
	if d == nil {
		return "pipeline: 暂无 pipeline 记录"
	}
	return fmt.Sprintf("pipeline stage=deploy action=%s keyword=%s reason=%s",
		d.Action, d.Keyword, d.Reason)
}

func event(stage, transition, verdict, keyword string) StageEvent {
	return StageEvent{Stage: stage, Transition: transition, Verdict: verdict, Keyword: keyword}
}
