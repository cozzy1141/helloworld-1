package main

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/stickland1101/bridge/internal/actionschain"
)

func main() {
	var in struct {
		Runs   []actionschain.Run    `json:"runs"`
		Canary actionschain.Canary   `json:"canary"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&in); err != nil {
		fmt.Println("UNKNOWN")
		os.Exit(3)
	}
	v := actionschain.Judge(in.Runs, in.Canary)
	fmt.Println(v)
	switch v {
	case "PASS":
		os.Exit(0)
	case "FAIL":
		os.Exit(1)
	default:
		os.Exit(3)
	}
}
