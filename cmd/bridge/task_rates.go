package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/taskrates"
)

// cmdTaskRates is the S0 three-rate wiring surface. It persists real-row
// observations in the existing append-only events ledger (dedupe_key is the
// observation identity), reads them back, and reconciles writer vs reader in
// one batch. It never writes the S1 task authority tables.
//
//	bridge task-rates wire     [-db PATH] -rates-json FILE|- [-json]
//	bridge task-rates write    [-db PATH] -rates-json FILE|- [-json]
//	bridge task-rates read     [-db PATH] [-json]
//	bridge task-rates reconcile [-db PATH] -rates-json FILE|- [-json]
func cmdTaskRates(args []string) {
	if len(args) == 0 {
		taskRatesUsage()
		os.Exit(2)
	}
	switch args[0] {
	case "wire":
		taskRatesWire(args[1:])
	case "write":
		taskRatesWrite(args[1:])
	case "read":
		taskRatesRead(args[1:])
	case "reconcile":
		taskRatesReconcile(args[1:])
	case "help", "-h", "--help":
		taskRatesUsage()
	default:
		fmt.Fprintf(os.Stderr, "bridge task-rates: unknown subcommand %q\n", args[0])
		taskRatesUsage()
		os.Exit(2)
	}
}

func taskRatesUsage() {
	fmt.Fprint(os.Stderr, `用法:
  bridge task-rates wire      [-db PATH] -rates-json FILE|- [-json]  # writer+reader+reconcile+replay 同批
  bridge task-rates write     [-db PATH] -rates-json FILE|- [-json]
  bridge task-rates read      [-db PATH] [-json]
  bridge task-rates reconcile [-db PATH] -rates-json FILE|- [-json]

三率 observation 只写既有 events 账本的 task.rate.observed 命名空间，
dedupe_key=task-rate:<rate>:<window>:<status>:<num>:<den>:<source-fp>。
OK 必须带正分母与真 rate；UNKNOWN 必须 rate=null 且有 reason，绝不渲染成 0%。
本命令不写 S1 的 tasks/task_events/task_observations。
`)
}

type taskRatesFlags struct {
	db      string
	rates   string
	jsonOut bool
}

func newTaskRatesFlags(name string) (*flag.FlagSet, *taskRatesFlags) {
	fs := flag.NewFlagSet(name, flag.ExitOnError)
	f := &taskRatesFlags{}
	fs.StringVar(&f.db, "db", bridgedb.DefaultPath(), "统一 DB 文件")
	fs.StringVar(&f.rates, "rates-json", "", "三率 observation JSON（数组或单个对象；- 为 stdin）")
	fs.BoolVar(&f.jsonOut, "json", false, "输出 JSON")
	return fs, f
}

func taskRatesOpen(path string, readOnly bool) (*bridgedb.Store, error) {
	if readOnly {
		if _, err := os.Stat(path); err != nil {
			return nil, err
		}
	}
	return bridgedb.Open(context.Background(), bridgedb.Options{
		Path: path, ReadOnly: readOnly, Role: "task-rates-cli", NoRegister: true,
		WriterLockTimeout: 5 * time.Second,
	})
}

func loadRateObservations(path string) ([]taskrates.Observation, error) {
	var raw []byte
	var err error
	switch path {
	case "":
		return nil, errors.New("-rates-json is required")
	case "-":
		raw, err = io.ReadAll(os.Stdin)
	default:
		raw, err = os.ReadFile(path)
	}
	if err != nil {
		return nil, err
	}
	var many []taskrates.Observation
	if err := json.Unmarshal(raw, &many); err == nil {
		return many, nil
	}
	var one taskrates.Observation
	if err := json.Unmarshal(raw, &one); err != nil {
		return nil, fmt.Errorf("parse observations: %w", err)
	}
	return []taskrates.Observation{one}, nil
}

func taskRatesWrite(args []string) {
	fs, f := newTaskRatesFlags("task-rates write")
	_ = fs.Parse(args)
	obs, err := loadRateObservations(f.rates)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge task-rates write: %v\n", err)
		os.Exit(2)
	}
	st, err := taskRatesOpen(f.db, false)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge task-rates write: %v\n", err)
		os.Exit(1)
	}
	defer st.Close()
	res, err := taskrates.Write(context.Background(), st, obs)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge task-rates write: %v\n", err)
		os.Exit(1)
	}
	if f.jsonOut {
		writeJSON(os.Stdout, res)
		return
	}
	fmt.Printf("task-rates write: requested=%d new=%d existing=%d ledger=%d->%d\n",
		res.Requested, res.New, res.Existing, res.Before, res.After)
}

func taskRatesRead(args []string) {
	fs, f := newTaskRatesFlags("task-rates read")
	_ = fs.Parse(args)
	st, err := taskRatesOpen(f.db, true)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge task-rates read: %v\n", err)
		os.Exit(1)
	}
	defer st.Close()
	latest, err := taskrates.ReadLatest(context.Background(), st)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge task-rates read: %v\n", err)
		os.Exit(1)
	}
	if f.jsonOut {
		writeJSON(os.Stdout, latest)
		return
	}
	if len(latest) == 0 {
		fmt.Println("task-rates read: no observations")
		return
	}
	for _, p := range latest {
		fmt.Printf("%-18s status=%-7s %d/%d rate=%v dedupe=%s seq=%d\n",
			p.RateName, p.Status, p.Numerator, p.Denominator, p.Rate, p.DedupeKey, p.Seq)
	}
}

func taskRatesReconcile(args []string) {
	fs, f := newTaskRatesFlags("task-rates reconcile")
	_ = fs.Parse(args)
	obs, err := loadRateObservations(f.rates)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge task-rates reconcile: %v\n", err)
		os.Exit(2)
	}
	st, err := taskRatesOpen(f.db, true)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge task-rates reconcile: %v\n", err)
		os.Exit(1)
	}
	defer st.Close()
	latest, err := taskrates.ReadLatest(context.Background(), st)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge task-rates reconcile: %v\n", err)
		os.Exit(1)
	}
	rows := taskrates.Reconcile(obs, latest)
	ok := true
	for _, r := range rows {
		if r.Class != "MATCH" {
			ok = false
		}
	}
	if f.jsonOut {
		writeJSON(os.Stdout, map[string]any{"ok": ok, "rows": rows})
	} else {
		for _, r := range rows {
			fmt.Printf("%-18s %-7s %s\n", r.RateName, r.Class, r.Reason)
		}
	}
	if !ok {
		os.Exit(1)
	}
}

func taskRatesWire(args []string) {
	fs, f := newTaskRatesFlags("task-rates wire")
	_ = fs.Parse(args)
	obs, err := loadRateObservations(f.rates)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge task-rates wire: %v\n", err)
		os.Exit(2)
	}
	st, err := taskRatesOpen(f.db, false)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge task-rates wire: %v\n", err)
		os.Exit(1)
	}
	defer st.Close()
	res, err := taskrates.Wire(context.Background(), st, obs)
	if err != nil {
		fmt.Fprintf(os.Stderr, "bridge task-rates wire: %v\n", err)
		os.Exit(1)
	}
	if f.jsonOut {
		writeJSON(os.Stdout, res)
	} else {
		for _, c := range res.Checks {
			fmt.Printf("%-5s %-24s %s\n", c.Status, c.ID, c.Detail)
		}
	}
	if !res.OK {
		os.Exit(1)
	}
}
