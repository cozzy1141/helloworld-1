package pipelinedeploy

import (
	"strings"
	"testing"
)

const (
	digestA = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	digestB = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

func ticketJSON(digest string) []byte {
	return []byte(`{"row_id":"pipeline-push-merge-deploy","trunk":"feature-bridge",` +
		`"sha":"abc123","image":"ghcr.io/cozzy1141/helloworld-bridge-control",` +
		`"digest":"` + digest + `","previous_digest":"` + digestA + `",` +
		`"components":["bridge-control","bridge-dash"],` +
		`"dash_env_file":"/home/collin/.config/bridge/dash.env",` +
		`"canary_checks":["healthz","dash","true_row"]}`)
}

// S1 happy: new digest + canary three checks pass -> deploy ok event.
func TestDecideDeployOK(t *testing.T) {
	tk, err := ParseClaimTicket(ticketJSON(digestB))
	if err != nil {
		t.Fatal(err)
	}
	d := Decide(tk, digestA, Canary{Healthz: true, Dash: true, TrueRow: true, Digest: digestB})
	if d.Action != ActionDeploy || d.Keyword != "pipeline_deploy_ok" {
		t.Fatalf("got %+v", d)
	}
	if len(d.Events) == 0 || d.Events[len(d.Events)-1].Stage != "deploy" {
		t.Fatalf("events %+v", d.Events)
	}
}

// S2 boundary: same digest -> noop, no restart.
func TestDecideSameDigestNoop(t *testing.T) {
	tk, _ := ParseClaimTicket(ticketJSON(digestA))
	d := Decide(tk, digestA, Canary{})
	if d.Action != ActionNoop || d.Keyword != "pipeline_noop" {
		t.Fatalf("got %+v", d)
	}
}

// S3 error: canary fail -> rollback to previous digest.
func TestDecideCanaryFailRollback(t *testing.T) {
	tk, _ := ParseClaimTicket(ticketJSON(digestB))
	d := Decide(tk, digestA, Canary{Healthz: false, Dash: true, TrueRow: true, Digest: digestB})
	if d.Action != ActionRollback || d.Keyword != "pipeline_rollback" || d.TargetDigest != digestA {
		t.Fatalf("got %+v", d)
	}
}

// S3/S7: missing/pruned digest -> unknown, never fake deploy.
func TestParseRejectsBadDigestAndSecret(t *testing.T) {
	if _, err := ParseClaimTicket(ticketJSON("latest")); err == nil {
		t.Fatal("tag digest accepted")
	}
	bad := []byte(`{"row_id":"x","digest":"` + digestB + `","ssh_key":"nope"}`)
	if _, err := ParseClaimTicket(bad); err == nil {
		t.Fatal("secret field accepted")
	}
	tk, _ := ParseClaimTicket(ticketJSON(digestB))
	d := Decide(tk, "", Canary{Healthz: true, Dash: true, TrueRow: true, Digest: ""})
	if d.Action != ActionUnknown {
		t.Fatalf("missing current/canary digest got %+v", d)
	}
}

// S5 regression: canary digest mismatch is not ok (no fake green).
func TestDecideCanaryDigestMismatchRollback(t *testing.T) {
	tk, _ := ParseClaimTicket(ticketJSON(digestB))
	d := Decide(tk, digestA, Canary{Healthz: true, Dash: true, TrueRow: true, Digest: digestA})
	if d.Action != ActionRollback {
		t.Fatalf("got %+v", d)
	}
}

// S6/S8 presentation: empty neutral, failure carries stage+reason, no fake digest.
func TestStatusLine(t *testing.T) {
	if s := StatusLine(nil); strings.Contains(s, "Error") || !strings.Contains(s, "暂无") {
		t.Fatalf("empty %q", s)
	}
	tk, _ := ParseClaimTicket(ticketJSON(digestB))
	d := Decide(tk, digestA, Canary{Digest: digestB})
	s := StatusLine(&d)
	if !strings.Contains(s, "deploy") || !strings.Contains(s, "pipeline_rollback") {
		t.Fatalf("fail line %q", s)
	}
}
