package credbroker

import "strings"

// CloneTier is the checkout recipe class for one authorized git clone.
//
// The tier is deliberately about traffic, not about authorization: the
// token/entry/repo/op gate already ran (AuthorizeOp), and DecideCloneTier only
// judges the ref dimension plus the promisor state.
type CloneTier string

const (
	// CloneTierLanePartial is an ordinary lane checkout: one branch, full
	// commit/tree history, blobs fetched lazily through the broker.
	CloneTierLanePartial CloneTier = "lane-partial"
	// CloneTierMergeFull is an integration/merge checkout: full history and
	// all objects. Merge ancestry checks must never run on a shallow or
	// promisor-incomplete clone.
	CloneTierMergeFull CloneTier = "merge-full"
	// CloneTierSafeFull is the downgrade when the promisor remote is
	// revoked or its revocation state is unresolved: one complete branch with
	// no filter, so checkout cannot leave missing blobs that can no longer be
	// fetched lazily.
	CloneTierSafeFull CloneTier = "promisor-revoked-full"
	// CloneTierReject means the ref is outside the grant or is a protected
	// integration ref without a merge binding.
	CloneTierReject CloneTier = "reject"
)

// PromisorState is the resolved usability of the partial-clone promisor
// remote. Unknown is treated like revoked: never default to a partial clone
// whose lazy fetches might be impossible.
type PromisorState string

const (
	PromisorAvailable PromisorState = "available"
	PromisorRevoked   PromisorState = "revoked"
	PromisorUnknown   PromisorState = "unknown"
)

// ClonePlan is the decided recipe. Args are git clone flags (after the URL,
// before the destination); Ref is always the requested full ref name.
type ClonePlan struct {
	Tier   CloneTier
	Ref    string
	Args   []string
	Reason string
}

// cloneBranchName is what `git clone --branch` accepts: a short branch/tag
// name, not a full ref. Git resolves it under refs/heads and refs/tags; passing
// refs/heads/x verbatim fails with "Remote branch refs/heads/x not found".
func cloneBranchName(ref string) string {
	for _, prefix := range []string{"refs/heads/", "refs/tags/"} {
		if strings.HasPrefix(ref, prefix) {
			return strings.TrimPrefix(ref, prefix)
		}
	}
	return ref
}

func cloneArgs(ref string, singleBranch, partial bool) []string {
	args := make([]string, 0, 6)
	if singleBranch {
		args = append(args, "--single-branch")
	}
	args = append(args, "--no-tags")
	if partial {
		args = append(args, "--filter=blob:none")
	}
	return append(args, "--branch", cloneBranchName(ref))
}

// DecideCloneTier chooses the clone recipe for one grant and ref.
//
// Rules, in order:
//  1. A malformed ref or a ref_deny hit is refused.
//  2. A ref explicitly bound by a merge grant gets a full clone (no shallow,
//     no filter, no single-branch).
//  3. A protected/integration ref without that binding is refused.
//  4. A ref outside ref_allow is refused.
//  5. Any promisor state other than available downgrades an ordinary lane to
//     a complete single-branch clone; only a known-usable promisor keeps the
//     lane single-branch + blob:none. Unresolved revocation is not a default
//     yes: lazy fetches may already be impossible.
//
// promisor means lazy fetches from the partial-clone promisor remote can
// succeed (available), cannot (revoked), or the revocation state is not
// resolved (unknown). It never widens the ref decision and never turns a
// merge checkout partial.
func DecideCloneTier(g Grant, ref string, promisor PromisorState) (ClonePlan, *Denial) {
	ref = strings.TrimSpace(ref)
	reject := func(code DenialCode, hint string) (ClonePlan, *Denial) {
		return ClonePlan{Tier: CloneTierReject, Ref: ref},
			&Denial{Code: code, Entry: g.Entry, Op: OpFetch, Scope: ref, Hint: hint}
	}
	if ref == "" || !strings.HasPrefix(ref, "refs/") {
		return reject(CodeBadRequest, "clone ref must be a full ref name")
	}
	for _, pat := range g.RefDeny {
		if matchRef(pat, ref) {
			return reject(CodeProtectedRef, "ref matches ref_deny")
		}
	}
	target, hasMerge, err := mergeGrantTarget(g)
	if err != nil {
		return reject(CodeProtectedRef, "invalid merge grant binding")
	}
	if hasMerge && ref == target && allowedMergeRef(ref) {
		return ClonePlan{Tier: CloneTierMergeFull, Ref: ref,
			Args:   cloneArgs(ref, false, false),
			Reason: "merge/integration checkout needs full history and objects"}, nil
	}
	if protectedPush(ref) || allowedMergeRef(ref) {
		return reject(CodeProtectedRef, "integration branch requires an explicit merge grant")
	}
	if !matchAnyRef(g.RefAllow, ref) {
		return reject(CodeScopeExceeded, "ref is outside ref_allow")
	}
	if promisor != PromisorAvailable {
		reason := "promisor remote revoked; fetch the branch eagerly instead of leaving missing blobs"
		if promisor != PromisorRevoked {
			reason = "promisor revocation unresolved; default to an eager single-branch fetch"
		}
		return ClonePlan{Tier: CloneTierSafeFull, Ref: ref,
			Args:   cloneArgs(ref, true, false),
			Reason: reason}, nil
	}
	return ClonePlan{Tier: CloneTierLanePartial, Ref: ref,
		Args:   cloneArgs(ref, true, true),
		Reason: "ordinary lane checkout; blobs fetched lazily over the broker"}, nil
}

// GrantsHaveMergeBinding reports whether any grant carries a valid merge
// binding (explicit MergeRef or legacy AllowIntegration form). Checkout
// repair uses it to pick the full clone tier: a merge session must never
// be repaired into a shallow/partial checkout. An invalid merge shape
// does not count (fail-closed to the ordinary recipe; authorization
// itself still refuses such grants elsewhere).
func GrantsHaveMergeBinding(grants []Grant) bool {
	for _, g := range grants {
		if _, has, err := mergeGrantTarget(g); err == nil && has {
			return true
		}
	}
	return false
}
