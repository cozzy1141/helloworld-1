package verdict

import "testing"

func TestSignThreeStates(t *testing.T) {
	l2 := Handle{Kind: KindTrueRowL2, ID: "row-1"}
	l3 := Handle{Kind: KindChainL3, ID: "win-1"}
	cases := []struct {
		name  string
		claim Claim
		want  State
	}{
		{"no handles fake done", Claim{ClaimedDone: true}, Unverified},
		{"report only fake done", Claim{ClaimedDone: true, Handles: []Handle{{Kind: KindReport, ID: "r.md"}}}, Unverified},
		{"package only", Claim{ClaimedDone: true, Handles: []Handle{{Kind: KindPackage, ID: "p.tgz"}}}, Unverified},
		{"merged+deployed no true row", Claim{ClaimedDone: true, Handles: []Handle{{Kind: KindCommit, ID: "abc"}, {Kind: KindDeploy, ID: "sha-abc"}}}, Unverified},
		{"l2 without l3", Claim{ClaimedDone: true, Handles: []Handle{l2}}, Unverified},
		{"l3 without l2", Claim{ClaimedDone: true, Handles: []Handle{l3}}, Unverified},
		{"l2+l3 deliverable", Claim{ClaimedDone: true, Handles: []Handle{l2, l3}}, Deliverable},
		{"empty id handle ignored", Claim{ClaimedDone: true, Handles: []Handle{{Kind: KindTrueRowL2, ID: ""}, l3}}, Unverified},
		{"blocked named", Claim{Blocker: &Blocker{Reason: "no cred", Owner: "main", Deadline: "2026-12-29"}}, Blocked},
		{"blocked unnamed owner", Claim{Blocker: &Blocker{Reason: "no cred", Deadline: "2026-12-29"}}, Unverified},
		{"blocked no deadline", Claim{Blocker: &Blocker{Reason: "no cred", Owner: "main"}}, Unverified},
		{"deliverable beats blocker", Claim{ClaimedDone: true, Handles: []Handle{l2, l3}, Blocker: &Blocker{Reason: "x", Owner: "o", Deadline: "d"}}, Deliverable},
	}
	for _, c := range cases {
		v := Sign(c.claim)
		if v.State != c.want {
			t.Errorf("%s: state=%s want %s reasons=%v", c.name, v.State, c.want, v.Reasons)
		}
		if len(v.Reasons) == 0 || v.Fingerprint == "" {
			t.Errorf("%s: verdict must carry reasons+fingerprint: %+v", c.name, v)
		}
	}
}

func TestFingerprintStableOrderIndependent(t *testing.T) {
	a := Sign(Claim{ClaimedDone: true, Handles: []Handle{{Kind: KindTrueRowL2, ID: "r1"}, {Kind: KindChainL3, ID: "w1"}, {Kind: KindReport, ID: "x.md"}}})
	b := Sign(Claim{ClaimedDone: true, Handles: []Handle{{Kind: KindChainL3, ID: "w1"}, {Kind: KindReport, ID: "x.md"}, {Kind: KindTrueRowL2, ID: "r1"}}})
	if a.Fingerprint != b.Fingerprint || a.State != b.State {
		t.Fatalf("same evidence set must judge once: %+v vs %+v", a, b)
	}
	c := Sign(Claim{ClaimedDone: true, Handles: []Handle{{Kind: KindTrueRowL2, ID: "r2"}, {Kind: KindChainL3, ID: "w1"}}})
	if c.Fingerprint == a.Fingerprint {
		t.Fatalf("different evidence must differ fingerprint")
	}
}
