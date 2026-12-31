package deadpkgguard

// sandboxgate removed from list 2026-12-29: re-landed with production
// caller (bridge sandboxgate check), no longer dead.
// Deleted lists internal packages removed as proven dead (zero importers
// in the beta tree, verified 2026-12-29). They must not return.
// mergequeue added 2027-01-01 (bridge-tdd-5 strangle slice 1): the
// combination-gate queue semantics live in trunk-gate.yml (Actions);
// the Go package had zero production importers (only its own thin CLI
// cmd/mergequeue), a duplicate queue set next to task-table truth.
var Deleted = []string{
	"bootstraprelease",
	"branchmgmt",
	"mergequeue",
	"mountguard",
	"publicrelease",
	"releasebootstrap",
	"sockpathguard",
}

// IsDeleted reports whether name is a removed dead package.
func IsDeleted(name string) bool {
	for _, d := range Deleted {
		if d == name {
			return true
		}
	}
	return false
}
