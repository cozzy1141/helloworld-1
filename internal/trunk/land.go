package trunk

import (
	"context"
	"strings"
)

// LandRequest is one candidate asking to enter main. All fields are
// self-verified by DecideLand; callers cannot skip a check by omitting one.
type LandRequest struct {
	Repo             string            `json:"repo"`
	TrainID          string            `json:"train_id"`
	Candidate        Candidate         `json:"candidate"`
	TestedTreeHash   string            `json:"tested_tree_hash"`
	Verdict          Verdict           `json:"verdict"`
	LiveMainHead     string            `json:"live_main_head"`
	ExpectedMainHead string            `json:"expected_main_head,omitempty"`
	Whitelist        map[string]string `json:"whitelist,omitempty"`
	Env              map[string]string `json:"env,omitempty"`
}

// LandResult is an auditable decision. It is written even when nothing is
// pushed, so shadow decisions have the same fields as real ones.
type LandResult struct {
	OK              bool    `json:"ok"`
	Eligible        bool    `json:"eligible"`
	Mode            string  `json:"mode"`
	Action          string  `json:"action"`
	Code            string  `json:"code,omitempty"`
	Detail          string  `json:"detail,omitempty"`
	Repo            string  `json:"repo"`
	TrainID         string  `json:"train_id"`
	Main            string  `json:"main"`
	CandidateParent string  `json:"candidate_parent"`
	CandidateHead   string  `json:"candidate_head"`
	TreeHash        string  `json:"tree_hash"`
	Verdict         Verdict `json:"verdict"`
	Pushed          bool    `json:"pushed"`
}

// PushFunc is the only way DecideLand can touch a remote ref. Shadow mode
// never calls it.
type PushFunc func(ctx context.Context, repo, ref, oldSHA, newSHA string) error

// DecideLand verifies a GREEN candidate against the recorded tested tree and
// live main head, then either denies closed, records a shadow would-land, or
// (only with both operator switches) fast-forwards main.
func DecideLand(ctx context.Context, req LandRequest, push PushFunc) (LandResult, error) {
	res := LandResult{
		Repo: req.Repo, TrainID: req.TrainID, Main: req.LiveMainHead,
		CandidateParent: req.Candidate.ParentSHA, CandidateHead: req.Candidate.HeadSHA,
		TreeHash: req.Candidate.TreeHash, Verdict: req.Verdict, Mode: "shadow",
	}
	deny := func(code, detail string) (LandResult, error) {
		res.OK, res.Eligible, res.Action, res.Code, res.Detail = false, false, "denied", code, detail
		return res, nil
	}
	if _, ok := req.Whitelist[req.Repo]; !ok {
		return deny(CodeRepoDenied, "repo is not in the lander whitelist")
	}
	if req.Verdict != VerdictGreen {
		return deny(CodeTrainNotGreen, "train is not GREEN")
	}
	if !isHexOID(req.Candidate.ParentSHA) || !isHexOID(req.Candidate.HeadSHA) || !isHexOID(req.Candidate.TreeHash) {
		return deny(CodeInvalidOID, "candidate object ids must be non-zero hex")
	}
	if strings.TrimSpace(req.TestedTreeHash) == "" || req.TestedTreeHash != req.Candidate.TreeHash {
		return deny(CodeTreeMismatch, "candidate tree does not match the GREEN tested tree")
	}
	if req.ExpectedMainHead != "" && req.ExpectedMainHead != req.LiveMainHead {
		return deny(CodeMainAdvanced, "main advanced past the expected head")
	}
	if req.Candidate.ParentSHA != req.LiveMainHead {
		return deny(CodeMainAdvanced, "candidate parent is not the live main head")
	}
	if !envTruthy(req.Env, EnvTrunkLandEnabled) {
		return deny(CodeLandDisabled, EnvTrunkLandEnabled+" is off (denied closed)")
	}
	res.Eligible = true
	if !envTruthy(req.Env, EnvTrunkLandReal) {
		res.OK, res.Action, res.Mode = true, "would-land", "shadow"
		res.Detail = EnvTrunkLandReal + " is off; recorded shadow decision only"
		return res, nil
	}
	if push == nil {
		return deny(CodePushFailed, "no push capability wired")
	}
	if err := push(ctx, req.Repo, "refs/heads/main", req.LiveMainHead, req.Candidate.HeadSHA); err != nil {
		res.OK, res.Eligible, res.Action, res.Code = false, false, "denied", CodePushFailed
		res.Detail = err.Error()
		return res, err
	}
	res.OK, res.Action, res.Mode, res.Pushed = true, "pushed", "real", true
	return res, nil
}
