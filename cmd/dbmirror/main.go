// Command dbmirror wires the DB-hub P0 read-only mirror reconcile judge
// to a real entry point: keeper tick pipes one observation JSON in, the
// keeper one-line + db_hub_mirror_reconcile evidence line come out.
package main

import (
	"os"

	"github.com/stickland1101/bridge/internal/dbmirror"
)

func main() {
	os.Exit(dbmirror.RunCLI(os.Args[1:], os.Stdin, os.Stdout))
}
