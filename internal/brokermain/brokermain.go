// Package brokermain is trunk gate #6: the broker main-permission model.
// Sessions hold capabilities without main; only the broker land endpoint may
// move main, and only after self-verifying GREEN + fast-forward + allowlist.
package brokermain

import "strings"

type Actor string

const (
	ActorSession Actor = "session"
	ActorBroker  Actor = "broker"
)

type Request struct {
	Actor        Actor
	Repo         string
	Ref          string
	CurrentMain  string
	Candidate    string
	ExpectedMain string
	Green        bool
	FastForward  bool
	Force        bool
	Allowlist    []string
}

type Verdict struct {
	Allow  bool
	State  string // would-land | allowed | denied
	Reason string
}

func validSHA(s string) bool {
	if len(s) != 40 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func normRef(ref string) string { return strings.TrimPrefix(ref, "refs/heads/") }

func deny(reason string) Verdict { return Verdict{Allow: false, State: "denied", Reason: reason} }

func Judge(r Request) Verdict {
	ref := normRef(r.Ref)
	if r.Repo == "" || r.Ref == "" || !validSHA(r.CurrentMain) || !validSHA(r.Candidate) || !validSHA(r.ExpectedMain) ||
		(r.Actor != ActorSession && r.Actor != ActorBroker) {
		return deny("invalid-request")
	}
	if r.Actor == ActorSession && ref == "main" {
		return deny("session-main-forbidden")
	}
	allowed := false
	for _, a := range r.Allowlist {
		if a == r.Repo {
			allowed = true
		}
	}
	if !allowed {
		return deny("repo-not-allowlisted")
	}
	isFeat := strings.HasPrefix(ref, "feat/") && len(ref) > len("feat/")
	if ref != "main" && !isFeat {
		return deny("ref-not-allowed")
	}
	if r.Actor == ActorBroker && ref != "main" {
		return deny("broker-main-only")
	}
	if r.Force {
		return deny("force-forbidden")
	}
	if r.Candidate == r.CurrentMain {
		return deny("noop")
	}
	if r.Actor == ActorSession {
		return Verdict{Allow: true, State: "allowed", Reason: "ok"}
	}
	if r.ExpectedMain != r.CurrentMain {
		return deny("stale-base")
	}
	if !r.Green {
		return deny("not-green")
	}
	if !r.FastForward {
		return deny("non-fast-forward")
	}
	return Verdict{Allow: true, State: "would-land", Reason: "ok"}
}

// AuditLine is the true-row keyword line for would-land/denied audit rows.
func AuditLine(r Request, v Verdict) string {
	return "broker_main state=" + v.State + " reason=" + v.Reason + " repo=" + r.Repo +
		" ref=" + normRef(r.Ref) + " candidate=" + r.Candidate
}
