package main

// Phase-1 unified-DB operations: health, migrate, and explicit import from the
// legacy lane-queue SQLite / relay-status JSON. All imports are opt-in; the
// legacy files remain authoritative and are only read here.

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/lanequeue"
	"github.com/stickland1101/bridge/internal/relayctl"
)

func cmdDB(args []string) {
	fs := flag.NewFlagSet("db", flag.ExitOnError)
	dbPath := fs.String("db", bridgedb.DefaultPath(), "统一 DB 文件")
	laneqPath := fs.String("laneq", lanequeue.DefaultPath(), "legacy lanequeue SQLite（只读）")
	statusPath := fs.String("relay-status", relayctl.DefaultStatusPath(), "legacy relay-status.json（只读）")
	jsonOut := fs.Bool("json", false, "输出 JSON")
	dryRun := fs.Bool("dry-run", false, "import: 只统计，不写统一 DB")

	flagArgs, rest := splitFlags(args, "json", "dry-run")
	fs.Parse(flagArgs)
	sub := "help"
	if len(rest) > 0 {
		sub = rest[0]
		rest = rest[1:]
	}
	switch sub {
	case "health":
		dbHealth(*dbPath, *jsonOut)
	case "migrate":
		dbMigrate(*dbPath, *jsonOut)
	case "import-laneq":
		dbImportLaneq(*dbPath, *laneqPath, *jsonOut, *dryRun)
	case "import-relay":
		dbImportRelay(*dbPath, *statusPath, *jsonOut, *dryRun)
	case "help", "-h", "--help":
		dbUsage(os.Stdout)
	default:
		fmt.Fprintf(os.Stderr, "未知 db 子命令 %q\n", sub)
		dbUsage(os.Stderr)
		os.Exit(2)
	}
	if len(rest) > 0 && sub != "health" && sub != "migrate" && sub != "import-laneq" && sub != "import-relay" {
		fmt.Fprintf(os.Stderr, "db %s 不接受位置参数: %s\n", sub, strings.Join(rest, " "))
		os.Exit(2)
	}
}

func dbUsage(w io.Writer) {
	fmt.Fprint(w, `用法: bridge db <health|migrate|import-laneq|import-relay> [flags]

health        [-db PATH] [-json]           只读打开并检查 schema/状态；不创建、不迁移
migrate       [-db PATH] [-json]           创建/升级统一 DB（显式命令）
import-laneq  [-db PATH] [-laneq PATH] [-dry-run] [-json]
             从 legacy lanequeue 导入票据与事件元数据；不导入 prompt 正文/事件 detail
import-relay  [-db PATH] [-relay-status PATH] [-dry-run] [-json]
             从 relay-status.json 导入 group 当前状态（JSON 仍是权威）

默认 DB: `+bridgedb.DefaultPath()+`
phase 1 默认全部关闭：组件只在 BRIDGE_DB_ENABLE/BRIDGE_DB_DUAL_WRITE/BRIDGE_DB
显式开启时双写；读取还需 BRIDGE_DB_READ 列出域。任何失败都回退 legacy。
`)
}

func dbHealth(path string, jsonOut bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	store, err := bridgedb.Open(ctx, bridgedb.Options{
		Path: path, Role: "db-cli", ReadOnly: true, NoRegister: true,
	})
	if err != nil {
		if jsonOut {
			writeJSON(os.Stdout, map[string]any{"ok": false, "path": path, "error": err.Error()})
		} else {
			fmt.Fprintf(os.Stderr, "bridge db health: %v\n", err)
		}
		os.Exit(1)
	}
	defer store.Close()
	h := store.Health(ctx)
	stats := map[string]any{}
	if h.Status == "ok" {
		if ls, err := store.LaneQueueStats(ctx); err == nil {
			stats["lane_queue"] = ls
		}
		if rg, err := store.ListRelayGroups(ctx); err == nil {
			stats["relay_groups"] = len(rg)
		}
	}
	ok := h.Status == "ok"
	if jsonOut {
		writeJSON(os.Stdout, map[string]any{"ok": ok, "health": h, "stats": stats})
	} else {
		fmt.Printf("db: %s\nstatus: %s\nschema: %d (binary %d)\nrole: %s\n",
			h.Path, h.Status, h.SchemaVersion, h.BinarySchemaVersion, h.Role)
		if h.DegradedReason != "" {
			fmt.Printf("degraded: %s\n", h.DegradedReason)
		}
		if lq, ok := stats["lane_queue"].(bridgedb.LaneQueueStats); ok {
			fmt.Printf("lane_queue: total=%d queued=%d granted=%d dispatched=%d depth=%d\n",
				lq.Total, lq.Queued, lq.Granted, lq.Dispatched, lq.Depth)
		}
		if n, ok := stats["relay_groups"].(int); ok {
			fmt.Printf("relay_groups: %d\n", n)
		}
	}
	if !ok {
		os.Exit(1)
	}
}

func dbMigrate(path string, jsonOut bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	store, err := bridgedb.Open(ctx, bridgedb.Options{Path: path, Role: "db-cli"})
	if err != nil {
		if jsonOut {
			writeJSON(os.Stdout, map[string]any{"ok": false, "path": path, "error": err.Error()})
		} else {
			fmt.Fprintf(os.Stderr, "bridge db migrate: %v\n", err)
		}
		os.Exit(1)
	}
	defer store.Close()
	h := store.Health(ctx)
	if jsonOut {
		writeJSON(os.Stdout, map[string]any{"ok": h.Status == "ok", "health": h})
	} else {
		fmt.Printf("migrated: %s\nschema: %d (binary %d)\nstatus: %s\n",
			h.Path, h.SchemaVersion, h.BinarySchemaVersion, h.Status)
		if h.DegradedReason != "" {
			fmt.Printf("degraded: %s\n", h.DegradedReason)
		}
	}
	if h.Status != "ok" {
		os.Exit(1)
	}
}

func dbImportLaneq(dbPath, laneqPath string, jsonOut, dryRun bool) {
	if strings.EqualFold(strings.TrimSpace(os.Getenv(bridgedb.ModeEnv)), "service") {
		fmt.Fprintln(os.Stderr, "bridge db import-laneq: BRIDGE_DB_MODE=service 在 phase 1 未实现")
		os.Exit(2)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	exp, err := lanequeue.ExportSnapshot(ctx, laneqPath)
	if err != nil {
		dbImportErr("import-laneq", err, jsonOut)
	}
	result := map[string]any{
		"ok": true, "source": exp.Path, "tickets": len(exp.Tickets),
		"events": len(exp.Events), "dry_run": dryRun,
	}
	if dryRun {
		if jsonOut {
			writeJSON(os.Stdout, result)
		} else {
			fmt.Printf("source: %s\ntickets: %d\nevents: %d\ndry-run: 未写入\n",
				exp.Path, len(exp.Tickets), len(exp.Events))
		}
		return
	}
	store, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, Role: "db-cli"})
	if err != nil {
		dbImportErr("import-laneq", err, jsonOut)
	}
	defer store.Close()
	if h := store.Health(ctx); h.Status != "ok" {
		dbImportErr("import-laneq", fmt.Errorf("统一 DB degraded=%s，拒绝部分导入", h.DegradedReason), jsonOut)
	}
	importedTickets, importedEvents := 0, 0
	for _, t := range exp.Tickets {
		if _, err := store.UpsertLaneTicket(ctx, lanequeue.UnifiedLaneTicketForExport(t)); err != nil {
			dbImportErr("import-laneq", fmt.Errorf("ticket %s: %w", t.TicketID, err), jsonOut)
		}
		importedTickets++
	}
	for _, e := range exp.Events {
		payload, _ := json.Marshal(map[string]any{
			"legacy_event_id": e.ID, "ticket_id": e.TicketID, "dispatch_id": e.DispatchID,
		})
		if _, err := store.AppendEvent(ctx, bridgedb.EventInput{
			OccurredAt: e.TSMS, Level: "info", Kind: "laneq_" + e.Kind,
			Trace: e.DispatchID, PayloadJSON: string(payload),
			DedupeKey: fmt.Sprintf("laneq-event:%d", e.ID),
			Message:   "legacy lanequeue event (detail intentionally not imported)",
		}); err != nil {
			dbImportErr("import-laneq", fmt.Errorf("event %d: %w", e.ID, err), jsonOut)
		}
		importedEvents++
	}
	result["target"] = store.Path()
	result["imported_tickets"] = importedTickets
	result["imported_events"] = importedEvents
	if jsonOut {
		writeJSON(os.Stdout, result)
		return
	}
	fmt.Printf("source: %s\ntarget: %s\nimported tickets: %d\nimported events: %d\n",
		exp.Path, store.Path(), importedTickets, importedEvents)
}

func dbImportRelay(dbPath, statusPath string, jsonOut, dryRun bool) {
	if strings.EqualFold(strings.TrimSpace(os.Getenv(bridgedb.ModeEnv)), "service") {
		fmt.Fprintln(os.Stderr, "bridge db import-relay: BRIDGE_DB_MODE=service 在 phase 1 未实现")
		os.Exit(2)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	st, err := relayctl.LoadStatus(statusPath)
	if err != nil {
		dbImportErr("import-relay", err, jsonOut)
	}
	if len(st.Groups) == 0 {
		dbImportErr("import-relay", fmt.Errorf("%s 没有 relay group，拒绝清空统一表", statusPath), jsonOut)
	}
	result := map[string]any{
		"ok": true, "source": statusPath, "groups": len(st.Groups), "dry_run": dryRun,
	}
	if dryRun {
		if jsonOut {
			writeJSON(os.Stdout, result)
		} else {
			fmt.Printf("source: %s\ngroups: %d\ndry-run: 未写入\n", statusPath, len(st.Groups))
		}
		return
	}
	store, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, Role: "db-cli"})
	if err != nil {
		dbImportErr("import-relay", err, jsonOut)
	}
	defer store.Close()
	if h := store.Health(ctx); h.Status != "ok" {
		dbImportErr("import-relay", fmt.Errorf("统一 DB degraded=%s，拒绝部分导入", h.DegradedReason), jsonOut)
	}
	if err := relayctl.WriteUnifiedStatus(ctx, store, st); err != nil {
		dbImportErr("import-relay", err, jsonOut)
	}
	rows, err := store.ListRelayGroups(ctx)
	if err != nil {
		dbImportErr("import-relay", err, jsonOut)
	}
	result["target"] = store.Path()
	result["imported_groups"] = len(rows)
	if jsonOut {
		writeJSON(os.Stdout, result)
		return
	}
	fmt.Printf("source: %s\ntarget: %s\nimported groups: %d\n", statusPath, store.Path(), len(rows))
}

func dbImportErr(sub string, err error, jsonOut bool) {
	if jsonOut {
		writeJSON(os.Stdout, map[string]any{"ok": false, "error": err.Error()})
	} else {
		fmt.Fprintf(os.Stderr, "bridge db %s: %v\n", sub, err)
	}
	os.Exit(1)
}
