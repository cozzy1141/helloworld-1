package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/client"
)

func deletedFDs() int {
	ents, _ := os.ReadDir("/proc/self/fd")
	n := 0
	for _, e := range ents {
		target, err := os.Readlink(filepath.Join("/proc/self/fd", e.Name()))
		if err == nil && strings.Contains(target, "bridge-push-") && strings.HasSuffix(target, " (deleted)") {
			n++
		}
	}
	return n
}

func main() {
	b := client.Backend{Name: "agent", URL: os.Args[1], Token: os.Args[2], Exec: true, Session: true}
	c := client.New(b)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	local := os.Args[3]
	n, err := c.PushDirStream(ctx, local, "/work/smoke-fdleak", 0)
	if err != nil {
		fmt.Println("PUSH-ERR", err)
		os.Exit(1)
	}
	st, err := c.Stat(ctx, "/work/smoke-fdleak")
	if err != nil {
		fmt.Println("STAT-ERR", err)
		os.Exit(1)
	}
	data, err := c.GetFile(ctx, "/work/smoke-fdleak/keep.txt")
	if err != nil {
		fmt.Println("GETFILE-ERR", err)
		os.Exit(1)
	}
	fmt.Printf("SMOKE-OK push_bytes=%d stat_exists=%v entries=%d file=%q deleted_fds=%d\n",
		n, st.Exists, st.Entries, string(data), deletedFDs())
}
