package credtools

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/stickland1101/bridge/internal/laneqsink"
)

// Dispatch-side preflight auto-injection (capcheck follow-up).
//
// CheckGrantBinding needs an expectation; hand-typed Expect coordinates
// drift from the dispatch payload that actually placed the session. The
// dispatch side knows workdir+folder+repo at issuance time, so it injects
// them as env (ExpectEnv) and doctor/preflight reconstruct the expectation
// from env or -expect-* flags (flags win). Coordinates that disagree with
// each other block before any grant is consulted.

const (
	EnvExpectRepo     = "BRIDGE_EXPECT_REPO"
	EnvExpectWorkdir  = "BRIDGE_EXPECT_WORKDIR"
	EnvExpectFolderID = "BRIDGE_EXPECT_FOLDER_ID"
)

// ExpectEnvKeys are stripped with the other managed dispatch keys so a
// stale expectation never leaks into the next session.
var ExpectEnvKeys = []string{EnvExpectRepo, EnvExpectWorkdir, EnvExpectFolderID}

// ExpectFromDispatch auto-constructs the grant-binding expectation from
// dispatch coordinates. folderID=0 means "derive from workdir"; a nonzero
// folderID contradicting the workdir mapping is a dispatch-coordinate
// error (folder_mismatch), never silently overridden.
func ExpectFromDispatch(workdir string, folderID int, repo string) (GrantBindingWant, error) {
	_, mapped, err := laneqsink.MapWorkdir(workdir)
	if err != nil {
		return GrantBindingWant{}, fmt.Errorf("unknown_workdir: %w", err)
	}
	if folderID != 0 && folderID != mapped {
		return GrantBindingWant{}, fmt.Errorf(
			"folder_mismatch: workdir %s maps to folder %d, dispatch said %d",
			strings.TrimSpace(workdir), mapped, folderID)
	}
	return GrantBindingWant{
		Repo: strings.TrimSpace(repo), Workdir: strings.TrimSpace(workdir),
		FolderID: mapped,
	}, nil
}

// PreflightGrantBinding is the dispatch-side gate: auto-construct Expect
// from coordinates, judge the issued grant against it, and block with the
// reason codes surfaced when inconsistent.
func PreflightGrantBinding(self CapabilitySelf, workdir string, folderID int, repo string) (GrantBindingVerdict, error) {
	want, err := ExpectFromDispatch(workdir, folderID, repo)
	if err != nil {
		return GrantBindingVerdict{Reasons: []string{}}, err
	}
	v := CheckGrantBinding(self, want)
	if !v.Consistent {
		return v, fmt.Errorf("grant-binding inconsistent reasons=%s repo=%s workdir=%s",
			strings.Join(v.Reasons, ","), v.Repo, v.Workdir)
	}
	return v, nil
}

// ExpectEnv renders the expectation as dispatch env pairs. A workdir that
// does not map (non-/work session cwd) emits repo only: doctor then checks
// repo binding without inventing a folder. Empty repo+unmapped workdir
// emits nothing.
func ExpectEnv(repo, workdir string) []string {
	var out []string
	if r := strings.TrimSpace(repo); r != "" {
		out = append(out, EnvExpectRepo+"="+r)
	}
	if want, err := ExpectFromDispatch(workdir, 0, ""); err == nil {
		out = append(out,
			EnvExpectWorkdir+"="+want.Workdir,
			EnvExpectFolderID+"="+strconv.Itoa(want.FolderID))
	}
	return out
}

// expectFromEnv reads injected expectation coordinates. ok=false when no
// expectation was injected at all (legacy session: doctor stays silent).
func expectFromEnv(getenv func(string) string) (repo, workdir string, folderID int, ok bool) {
	repo = strings.TrimSpace(getenv(EnvExpectRepo))
	workdir = strings.TrimSpace(getenv(EnvExpectWorkdir))
	if n, err := strconv.Atoi(strings.TrimSpace(getenv(EnvExpectFolderID))); err == nil {
		folderID = n
	}
	return repo, workdir, folderID, repo != "" || workdir != "" || folderID != 0
}
