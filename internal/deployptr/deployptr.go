package deployptr

import "strings"

// Pointer is the deploy pointer, decoupled from build: building an image
// never moves it; only Flip with CI-ok + digest pin does.
type Pointer struct {
	SHA    string
	Digest string
	Train  string // "A" or "B" manual train
}

type Candidate struct {
	SHA      string
	Digest   string
	CIOk     bool
	TrafficOK bool
	DiskOK   bool
}

func validDigest(d string) bool {
	return strings.HasPrefix(d, "sha256:") && len(d) > len("sha256:")
}

// NextTrain alternates manual trains A<->B; unknown starts at A.
func NextTrain(cur string) string {
	if cur == "A" {
		return "B"
	}
	return "A"
}

// Flip moves pointer to candidate on the next train iff all gates pass.
// Returns new pointer and reason; on failure returns cur unchanged.
func Flip(cur Pointer, c Candidate) (Pointer, string) {
	if c.SHA == "" {
		return cur, "missing_sha"
	}
	if !validDigest(c.Digest) {
		return cur, "missing_digest_pin"
	}
	if !c.CIOk {
		return cur, "ci_not_ok"
	}
	if !c.TrafficOK {
		return cur, "traffic_budget"
	}
	if !c.DiskOK {
		return cur, "disk_budget"
	}
	if c.SHA == cur.SHA && c.Digest == cur.Digest {
		return cur, "noop_same_pointer"
	}
	return Pointer{SHA: c.SHA, Digest: c.Digest, Train: NextTrain(cur.Train)}, "flipped"
}

// Rollback restores previous pointer only if it is fully pinned.
func Rollback(cur, prev Pointer) (Pointer, string) {
	if prev.SHA == "" || !validDigest(prev.Digest) {
		return cur, "prev_not_pinned"
	}
	if prev.SHA == cur.SHA {
		return cur, "noop_same_pointer"
	}
	return prev, "rolled_back"
}
