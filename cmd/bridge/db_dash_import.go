package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/lanequeue"
	"github.com/stickland1101/bridge/internal/router"
	"github.com/stickland1101/bridge/internal/sched"
	"github.com/stickland1101/bridge/internal/sessionlog"
)

type dashImportOptions struct {
	dbPath       string
	backendsPath string
	leasesPath   string
	colabLease   string
	sessionsPath string
	laneqPath    string
	jsonOut      bool
	dryRun       bool
}

// dbImportDash snapshots legacy dash inputs into the unified DB. Legacy files
// remain authoritative; missing files are skipped (never recorded as an
// observed empty set), while an existing empty file publishes an observed
// empty snapshot.
func dbImportDash(o dashImportOptions) {
	if strings.EqualFold(strings.TrimSpace(os.Getenv(bridgedb.ModeEnv)), "service") {
		fmt.Fprintln(os.Stderr, "bridge db import-dash: BRIDGE_DB_MODE=service 在 phase 1 未实现")
		os.Exit(2)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	result := map[string]any{"ok": true, "dry_run": o.dryRun, "skipped": []string{}}
	skipped := []string{}
	now := time.Now().UnixMilli()

	// Read every legacy source before opening the target so dry-run and parse
	// errors never create or mutate the unified DB.
	var comps []bridgedb.DashComponent
	if compsPresent, err := dashReadComponents(o.backendsPath, now, &comps); err != nil {
		dbImportErr("import-dash/backends", err, o.jsonOut)
	} else if compsPresent {
		result["components"] = len(comps)
	} else {
		skipped = append(skipped, "components:"+o.backendsPath)
	}

	var leases []bridgedb.DashLease
	leasesPresent := false
	if present, err := dashReadLeases(o.leasesPath, now, &leases); err != nil {
		dbImportErr("import-dash/leases", err, o.jsonOut)
	} else if present {
		leasesPresent = true
		result["shim_leases"] = len(leases)
	} else {
		skipped = append(skipped, "leases:"+o.leasesPath)
	}
	colabSources := sched.DefaultLeaseSources()
	if strings.TrimSpace(o.colabLease) != "" {
		colabSources[0].Path = o.colabLease
	}
	before := len(leases)
	if err := dashAppendColabLeases(colabSources, now, &leases); err != nil {
		dbImportErr("import-dash/colab-leases", err, o.jsonOut)
	}
	result["colab_leases"] = len(leases) - before

	var events []sessionlog.Event
	sessionsPresent := false
	if ev, present, err := dashReadSessionlog(o.sessionsPath); err != nil {
		dbImportErr("import-dash/sessions", err, o.jsonOut)
	} else {
		sessionsPresent = present
		events = ev
	}
	var dashSessions []bridgedb.DashSession
	if sessionsPresent {
		dashSessions = dashSessionsFromEvents(events, now)
		result["sessions"] = len(dashSessions)
		result["events"] = len(events)
	} else {
		skipped = append(skipped, "sessions:"+o.sessionsPath)
		skipped = append(skipped, "events:"+o.sessionsPath)
	}

	var laneExp *lanequeue.Export
	if _, err := os.Stat(o.laneqPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			skipped = append(skipped, "lane_queue:"+o.laneqPath)
		} else {
			dbImportErr("import-dash/laneq", err, o.jsonOut)
		}
	} else {
		exp, err := lanequeue.ExportSnapshot(ctx, o.laneqPath)
		if err != nil {
			dbImportErr("import-dash/laneq", err, o.jsonOut)
		}
		laneExp = exp
		result["lane_queue_tickets"] = len(exp.Tickets)
		result["lane_queue_events"] = len(exp.Events)
	}
	result["skipped"] = skipped
	if o.dryRun {
		if o.jsonOut {
			writeJSON(os.Stdout, result)
		} else {
			fmt.Printf("dry-run: 未写入\n%v\n", result)
		}
		return
	}
	if len(comps)+len(leases)+len(events)+len(dashSessions) == 0 && laneExp == nil {
		dbImportErr("import-dash", fmt.Errorf("没有任何可导入的 legacy 数据源"), o.jsonOut)
	}

	store, err := bridgedb.Open(ctx, bridgedb.Options{Path: o.dbPath, Role: "db-cli"})
	if err != nil {
		dbImportErr("import-dash", err, o.jsonOut)
	}
	defer store.Close()
	if h := store.Health(ctx); h.Status != "ok" {
		dbImportErr("import-dash", fmt.Errorf("统一 DB degraded=%s，拒绝部分导入", h.DegradedReason), o.jsonOut)
	}
	watermarks := map[string]bridgedb.SourceObservation{}
	if _, ok := result["components"]; ok {
		obs, err := store.SyncDashComponents(ctx, comps, now)
		if err != nil {
			dbImportErr("import-dash/components", err, o.jsonOut)
		}
		watermarks["components"] = obs
	}
	if leasesPresent {
		obs, err := store.SyncDashLeases(ctx, leases, now)
		if err != nil {
			dbImportErr("import-dash/leases", err, o.jsonOut)
		}
		watermarks["leases"] = obs
	}
	if sessionsPresent {
		obs, err := store.SyncDashSessions(ctx, dashSessions, now)
		if err != nil {
			dbImportErr("import-dash/sessions", err, o.jsonOut)
		}
		watermarks["sessions"] = obs
		evInputs := dashEventInputs(events, now)
		eobs, err := store.SyncDashEvents(ctx, evInputs, now)
		if err != nil {
			dbImportErr("import-dash/events", err, o.jsonOut)
		}
		watermarks["events"] = eobs
	}
	if laneExp != nil {
		for _, t := range laneExp.Tickets {
			if _, err := store.UpsertLaneTicket(ctx, lanequeue.UnifiedLaneTicketForExport(t)); err != nil {
				dbImportErr("import-dash/laneq-ticket", fmt.Errorf("ticket %s: %w", t.TicketID, err), o.jsonOut)
			}
		}
		for _, e := range laneExp.Events {
			payload, _ := json.Marshal(map[string]any{
				"legacy_event_id": e.ID, "ticket_id": e.TicketID, "dispatch_id": e.DispatchID,
			})
			if _, err := store.AppendEvent(ctx, bridgedb.EventInput{
				OccurredAt: e.TSMS, Level: "info", Kind: "laneq_" + e.Kind,
				Trace: e.DispatchID, PayloadJSON: string(payload),
				DedupeKey: fmt.Sprintf("laneq-event:%d", e.ID),
				Message:   "legacy lanequeue event (detail intentionally not imported)",
			}); err != nil {
				dbImportErr("import-dash/laneq-event", fmt.Errorf("event %d: %w", e.ID, err), o.jsonOut)
			}
		}
		lobs, err := store.RecordDashLaneQueueObservation(ctx, now)
		if err != nil {
			dbImportErr("import-dash/laneq-observation", err, o.jsonOut)
		}
		watermarks["lane_queue"] = lobs
	}
	result["target"] = store.Path()
	result["watermarks"] = watermarks
	if o.jsonOut {
		writeJSON(os.Stdout, result)
		return
	}
	fmt.Printf("source -> %s\ncomponents=%v leases=%v sessions=%v events=%v lane_queue_tickets=%v skipped=%s\n",
		store.Path(), result["components"], result["leases"], result["sessions"],
		result["events"], result["lane_queue_tickets"], strings.Join(skipped, ","))
}

func dashReadComponents(path string, now int64, out *[]bridgedb.DashComponent) (bool, error) {
	if strings.TrimSpace(path) == "" {
		return false, nil
	}
	st, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return false, err
	}
	var cfg router.Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return false, fmt.Errorf("decode %s: %w", path, err)
	}
	updated := st.ModTime().Unix()
	if updated <= 0 {
		updated = now / 1000
	}
	seen := map[string]bool{}
	for _, b := range cfg.Backends {
		if b.Name == "" || seen[b.Name] {
			continue
		}
		seen[b.Name] = true
		kind := "remote"
		switch {
		case b.Local:
			kind = "local"
		case b.Kind == "resident":
			kind = "resident"
		case b.Kind == "leased" || b.Kind == "colab" || b.Kind == "kaggle" || b.Kind == "modelscope":
			kind = "leased"
		case b.Kind == "remote":
			kind = "remote"
		case b.Kind == "unknown" || b.Kind == "":
			kind = "remote"
		}
		meta, _ := json.Marshal(map[string]any{
			"provider":     b.Provider,
			"runtime_kind": b.Kind,
			"local":        b.Local,
			"env_tier":     b.EnvTier,
		})
		*out = append(*out, bridgedb.DashComponent{
			Name: b.Name, Kind: kind, URL: b.URL, Priority: b.Priority,
			SessionEnabled: b.Session, ExecEnabled: b.Exec,
			MaxSessions: b.MaxConcurrent, State: "active", UpdatedAt: updated,
			MetadataJSON: string(meta),
		})
	}
	return true, nil
}

func dashReadLeases(path string, now int64, out *[]bridgedb.DashLease) (bool, error) {
	if strings.TrimSpace(path) == "" {
		return false, nil
	}
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	list, err := sched.OpenStore(path).Observe()
	if err != nil {
		return false, err
	}
	seen := map[string]bool{}
	for _, l := range list {
		id := l.Key
		if id == "" {
			id = fmt.Sprintf("%s-%s-%d", l.Backend, l.Agent, l.CreatedAt)
		}
		for seen[id] {
			id += "-dup"
		}
		seen[id] = true
		safe := l
		safe.SessionID = ""
		safe.ResumeToken = ""
		nested, _ := json.Marshal(map[string]any{"lease": safe})
		var m map[string]any
		_ = json.Unmarshal(nested, &m)
		if m == nil {
			m = map[string]any{}
		}
		m["agent"] = l.Agent
		m["mode"] = l.Mode
		m["pid"] = l.PID
		m["start_ticks"] = l.StartTicks
		m["adapter_pid"] = l.AdapterPID
		m["est_local_mb"] = l.EstLocalMB
		m["est_remote_mb"] = l.EstRemoteMB
		meta, _ := json.Marshal(m)
		kind := "leased"
		if l.Mode == "local" || l.Backend == "local" {
			kind = "resident"
		}
		updated := l.HeartbeatAt
		if updated == 0 {
			updated = l.CreatedAt
		}
		if updated == 0 {
			updated = now / 1000
		}
		*out = append(*out, bridgedb.DashLease{
			LeaseID: id, Kind: kind, Source: "bridge", Backend: l.Backend,
			Role: "active", State: "active", RequestedAt: l.CreatedAt,
			HeartbeatAt: l.HeartbeatAt, UpdatedAt: updated,
			MetadataJSON: string(meta),
		})
	}
	return true, nil
}

func dashAppendColabLeases(sources []sched.LeaseSource, now int64, out *[]bridgedb.DashLease) error {
	existing := map[string]bool{}
	for _, l := range *out {
		existing[l.LeaseID] = true
	}
	st := sched.LoadColabRuntimeStateFromSources(sources, sched.DefaultColabControlPath(), sched.DefaultColabHealthPath())
	for _, cl := range st.ColabLeases() {
		kind := cl.LeaseKind()
		if kind == "" {
			kind = sched.LeaseKindColab
		}
		source := "bridge"
		switch kind {
		case sched.LeaseKindColab:
			source = "colab-lab"
		case sched.LeaseKindKaggle:
			source = "kaggle"
		case sched.LeaseKindModelScope:
			source = "modelscope"
		}
		id := cl.ID
		if id == "" {
			id = cl.Backend
		}
		if id == "" {
			continue
		}
		if existing[id] {
			id = "colab:" + id
		}
		existing[id] = true
		state := dashLeaseState(cl, now/1000)
		role := cl.Role
		if role != "warm" && role != "pool" {
			role = "active"
		}
		meta, _ := json.Marshal(map[string]any{"colab": cl})
		updated := cl.Updated
		if updated == 0 {
			updated = cl.Started
		}
		if updated == 0 {
			updated = now / 1000
		}
		*out = append(*out, bridgedb.DashLease{
			LeaseID: id, Kind: kind, Source: source, Backend: cl.Backend,
			Account: cl.Account, Provider: kind, Role: role, State: state,
			Generation: cl.Generation, RequestedAt: cl.Started, ActiveAt: cl.Started,
			ExpiresAt: cl.ExpiresAt, HeartbeatAt: cl.Updated, UpdatedAt: updated,
			RelayGroup: cl.Relay, Endpoint: cl.Endpoint, MetadataJSON: string(meta),
		})
	}
	return nil
}

func dashLeaseState(cl sched.ColabLease, now int64) string {
	status := strings.ToLower(strings.TrimSpace(cl.Status))
	if cl.Draining || status == "draining" {
		return "draining"
	}
	switch status {
	case "active", "ready", "online":
		return "active"
	case "starting", "pending", "requested":
		return "starting"
	case "lost", "failed", "error":
		return "lost"
	case "stopped", "terminated", "expired", "cancelled":
		return "stopped"
	}
	if cl.ExpiresAt > 0 && cl.ExpiresAt <= now {
		return "stopped"
	}
	return "active"
}

func dashReadSessionlog(path string) ([]sessionlog.Event, bool, error) {
	if strings.TrimSpace(path) == "" {
		return nil, false, nil
	}
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, err
	}
	events, _, err := sessionlog.ReadTailChecked(path, 4096)
	if err != nil {
		return nil, true, err
	}
	return events, true, nil
}

func dashSessionsFromEvents(events []sessionlog.Event, nowMS int64) []bridgedb.DashSession {
	sessions := sessionlog.BuildSessionsAt(events, time.Unix(nowMS/1000, 0), sessionlog.ShimAlive)
	out := make([]bridgedb.DashSession, 0, len(sessions))
	for _, s := range sessions {
		state := "active"
		switch s.State {
		case "running", "stale":
			state = "active"
		case "lost":
			state = "lost"
		default:
			state = "ended"
		}
		reason := s.Reason
		if len(reason) > 1024 {
			reason = reason[:1024]
		}
		meta, _ := json.Marshal(map[string]any{"session": s})
		sid := s.ID
		if sid == "" {
			sid = s.SID
		}
		if sid == "" {
			continue
		}
		out = append(out, bridgedb.DashSession{
			SessionID: sid, Trace: findSessionTrace(s), Backend: s.Backend,
			State: state, StartedAt: s.Start, HeartbeatAt: s.LastActive,
			EndedAt: s.End, ExitCode: s.Code, Reason: reason,
			MetadataJSON: string(meta),
		})
	}
	return out
}

func findSessionTrace(s sessionlog.Session) string {
	for i := len(s.Events) - 1; i >= 0; i-- {
		if s.Events[i].Trace != "" {
			return s.Events[i].Trace
		}
	}
	return ""
}

func dashEventInputs(events []sessionlog.Event, nowMS int64) []bridgedb.EventInput {
	out := make([]bridgedb.EventInput, 0, len(events))
	for _, e := range events {
		payload, _ := json.Marshal(e)
		level := "info"
		if e.Fail {
			level = "error"
		}
		msg := e.Reason
		if len(msg) > 4096 {
			msg = msg[:4096]
		}
		occ := e.TS * 1000
		if occ == 0 {
			occ = nowMS
		}
		out = append(out, bridgedb.EventInput{
			OccurredAt: occ, Source: "bridge", Level: level,
			Kind: "session." + strings.ToLower(e.Kind), Trace: e.Trace,
			SessionID: e.ID, Backend: e.Backend, Message: msg,
			PayloadJSON: string(payload),
			DedupeKey:   fmt.Sprintf("sessionlog:%s:%s:%d:%s:%d", e.ID, e.Kind, e.TS, e.Trace, e.MS),
		})
	}
	return out
}
