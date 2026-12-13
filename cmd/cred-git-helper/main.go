// Command cred-git-helper is the only lane-side piece of the cred-broker POC.
//
// It answers a git credential request from the token in the environment:
//
//	git config --global credential.helper '!cred-git-helper'
//	export BRIDGE_CRED_TOKEN=cbt_...
//
// The token never touches .git/config, the remote URL, argv or disk; it is
// read from BRIDGE_CRED_TOKEN when git asks for a credential. Nothing is
// printed on failure, so a missing token degrades to "no credential" instead
// of a confusing interactive prompt.
package main

import (
	"bufio"
	"fmt"
	"os"
	"strings"
)

func main() {
	op := ""
	if len(os.Args) > 1 {
		op = os.Args[1]
	}
	token := strings.TrimSpace(os.Getenv("BRIDGE_CRED_TOKEN"))
	user := strings.TrimSpace(os.Getenv("BRIDGE_CRED_USERNAME"))
	if user == "" {
		user = "x-access-token"
	}

	// Consume the request (git writes "key=value" lines then a blank line) so
	// git does not see a closed pipe.
	sc := bufio.NewScanner(os.Stdin)
	for sc.Scan() {
		if strings.TrimSpace(sc.Text()) == "" {
			break
		}
	}

	switch op {
	case "get":
		if token == "" {
			return
		}
		fmt.Printf("username=%s\npassword=%s\n", user, token)
	case "store", "erase":
		// Nothing is persisted: the token lives in the environment only.
	}
}
