// Command installer is a disposable fixture entrypoint for the credential
// direct-fetch canary R2 (lane 1218). It calls the real credtools.RunInstall
// path so the fixture exercises the production flag-on/flag-off gitconfig
// rewrite without building or invoking the full bridge binary.
package main

import (
	"os"

	"github.com/stickland1101/bridge/internal/credtools"
)

func main() {
	os.Exit(credtools.RunInstall(os.Args[1:], os.Stdout, os.Stderr))
}
