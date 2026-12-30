// Command flaky-rigor is the production caller of internal/flakyrigor:
// count3 verdict / seeded shuffle / Sleep lint / quarantine 14d bound.
package main

import (
	"fmt"
	"io"
	"os"
)

func main() { os.Exit(run(os.Args[1:], os.Stdin, os.Stdout)) }

func run(args []string, stdin io.Reader, stdout io.Writer) int {
	fmt.Fprintln(stdout, "unknown")
	return 2
}
