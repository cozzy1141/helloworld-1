package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/stickland1101/bridge/internal/sched"
)

// cmdSchedReplay 回放 DYN-ROUTE 决策行：解析记录里的原始输入与 now，重新
// 打分并与记录分数对账；对不上即非零退出。stdin 或 -file 均可。
func cmdSchedReplay(args []string) {
	fs := flag.NewFlagSet("sched replay", flag.ExitOnError)
	file := fs.String("file", "", "DYN-ROUTE 日志文件（空=stdin）")
	_ = fs.Parse(args)
	var raw []byte
	var err error
	if strings.TrimSpace(*file) == "" {
		raw, err = io.ReadAll(os.Stdin)
	} else {
		raw, err = os.ReadFile(*file)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "sched replay: %v\n", err)
		os.Exit(1)
	}
	decisions, err := sched.ReplayDynamicLines(strings.Split(string(raw), "\n"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "sched replay: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("REPLAY ok decisions=%d\n", len(decisions))
	for _, d := range decisions {
		fmt.Printf("REPLAY candidate=%s score=%.3f source_weight=%.0f dispatch=%t\n",
			d.Input.Name, d.Score, d.SourceW, d.Dispatchable())
	}
}
