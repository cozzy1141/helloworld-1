// Git credential helper: the only lane-side piece that speaks git.
//
// It answers a git credential request from the token in the environment:
//
//	git config --global credential.helper '!cred-git-helper'
//	export BRIDGE_CRED_TOKEN=cbt_...
//
// or, on a lane that only ever receives the single `bridge` binary:
//
//	git config --global credential.helper '!/usr/local/bin/bridge cred-git-helper'
//
// The token never touches .git/config, the remote URL, argv or disk; it is
// read from BRIDGE_CRED_TOKEN when git asks for a credential. Nothing is
// printed on failure, so a missing token degrades to "no credential" instead
// of a confusing interactive prompt.
//
// The same code backs cmd/cred-git-helper and `bridge cred-git-helper`.
package credtools

import (
	"bufio"
	"fmt"
	"io"
	"strings"
)

// EnvCredToken is the capability token variable git's helper reads. It is the
// same name the standalone binary has always used; never rename it.
const EnvCredToken = "BRIDGE_CRED_TOKEN"

// EnvCredUsername optionally overrides the git username. Defaults to
// "x-access-token", which GitHub accepts for installation tokens.
const EnvCredUsername = "BRIDGE_CRED_USERNAME"

// DefaultCredUsername is reported as the git username when the lane does not
// override it.
const DefaultCredUsername = "x-access-token"

// RunGitHelper implements the git credential-helper protocol. args is the
// helper's argv (args[0] is normally get|store|erase, supplied by git). It
// never fails loudly: an empty token means "no credential".
func RunGitHelper(args []string, getenv func(string) string, stdin io.Reader, stdout io.Writer) int {
	op := ""
	if len(args) > 0 {
		op = args[0]
	}
	token := strings.TrimSpace(getenv(EnvCredToken))
	user := strings.TrimSpace(getenv(EnvCredUsername))
	if user == "" {
		user = DefaultCredUsername
	}

	// Consume the request (git writes "key=value" lines then a blank line) so
	// git does not see a closed pipe.
	if stdin != nil {
		sc := bufio.NewScanner(stdin)
		for sc.Scan() {
			if strings.TrimSpace(sc.Text()) == "" {
				break
			}
		}
	}

	switch op {
	case "get":
		if token == "" {
			return 0
		}
		fmt.Fprintf(stdout, "username=%s\npassword=%s\n", user, token)
	case "store", "erase":
		// Nothing is persisted: the token lives in the environment only.
	}
	return 0
}
