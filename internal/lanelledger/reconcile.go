package lanelledger

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/dispatch"
	"github.com/stickland1101/bridge/internal/lanequeue"
	"github.com/stickland1101/bridge/internal/tasklog"
)

// Reconciler defaults. The stall/zombie numbers intentionally match the queue
// settler's model (10m / 90m) instead of inventing a second set of thresholds.
const (
	DefaultReconcileInterval = 60 * time.Second
	DefaultSpawnAfter        = 15 * time.Minute
	DefaultMergeOverdueAfter = 2 * time.Hour
	DefaultMergeP0After      = 6 * time.Hour
	DefaultGitCacheTTL       = 5 * time.Minute
	DefaultTailBytes         = lanequeue.DefaultSettleTailBytes
	DefaultOversizeBytes     = int64(10 * 1024 * 1024)
)

// ReconcileOptions controls one single-writer reconciliation pass. Zero
// durations take the defaults above.
type ReconcileOptions struct {
	Now            time.Time
	TranscriptRoot string
	InboxRoot      string
	LegacyQueueDB  string
	DispatchLedger string
	TasksPath      string
	CodegDB        string

	StallAfter    time.Duration
	ZombieAfter   time.Duration
	SpawnAfter    time.Duration
	OversizeBytes int64
	MergeAfter    time.Duration
	MergeP0After  time.Duration
	GitCacheTTL   time.Duration
	GitTimeout    time.Duration
	GitCachePath  string

	VerifyRemote     bool
	DisableSettle    bool
	DisableEvaluate  bool
	SkipQueueSync    bool
	SkipDispatchSync bool
	SkipTaskSync     bool
	SkipCodegSync    bool

	// MaterializeQueueBindings writes real lane_queue and lane_bindings rows
	// from legacy queue / dispatch ledger / reconciled lanes. The resident
	// reconciler-owner defaults this on; other reconcile callers may opt in.
	MaterializeQueueBindings bool
	// MaterializePipeline writes real changes/trains/pipeline_events rows from
	// the reconciled lanes and runs the pipeline reconciliation check in the
	// same pass. The resident reconciler-owner defaults this on; other callers
	// may opt in.
	MaterializePipeline bool
	// MaterializeTasks writes real tasks/task_events rows from the reconciled
	// lanes and runs task reconciliation in the same pass. The resident
	// reconciler-owner defaults this on; other callers may opt in.
	MaterializeTasks bool
	// Schedule runs the owner-driven lane_queue state machine after
	// materialization. Nil or off keeps every existing caller unchanged.
	Schedule *ScheduleOptions
	// SpawnCanaryWindow is the recent-session window for the spawn canary
	// probe counts. Zero takes DefaultSpawnCanaryWindow.
	SpawnCanaryWindow int
	// MaterializeSpawnCanary computes/persists the spawn canary probe
	// this pass. Opt-in like the Materialize* writers above: default
	// off, the resident reconciler-owner defaults it on, and CLI
	// reconcile-lanes/--watch never writes (no竞写 with the owner).
	// Env BRIDGE_SPAWN_CANARY_PROBE=off remains the kill switch.
	MaterializeSpawnCanary bool
	// MaterializeSpawnGuard computes/persists the spawn true-row guard
	// verdict (dual-caliber 20 zero-cancelled + successor true rows).
	// Opt-in like MaterializeSpawnCanary: default off, owner defaults
	// on, CLI never writes. Env BRIDGE_SPAWN_GUARD=off kill switch.
	// Requires the canary probe computed this pass or a persisted one.
	MaterializeSpawnGuard bool
	// spawnCancelledStreak is the trailing consecutive spawn-cancelled
	// count computed once per pass (see trailingSpawnCancelledStreak);
	// >=3 raises requeue backoff one tier.
	spawnCancelledStreak int
	// MaterializeFourFail judges four failure classes + stock closeout
	// and persists metrics_samples source=four-fail. Opt-in default
	// off; reconciler-owner defaults on. BRIDGE_FOURFAIL=off kills.
	MaterializeFourFail bool
}

// SourceStatus is the freshness口径 of one reconciliation input. Available
// false means UNKNOWN, never zero.
type SourceStatus struct {
	Name        string `json:"name"`
	Path        string `json:"path,omitempty"`
	Available   bool   `json:"available"`
	Rows        int    `json:"rows"`
	Reason      string `json:"reason,omitempty"`
	FreshnessMS int64  `json:"freshness_ms,omitempty"`
}

// RatingMaterial is the raw material for later lane rating.
type RatingMaterial struct {
	DurationMS      int64 `json:"duration_ms"`
	TranscriptBytes int64 `json:"transcript_bytes"`
	Checkpoints     int   `json:"checkpoints"`
	Delivered       bool  `json:"delivered"`
}

// ReconcileRow is one lane's reconciled, per-route view. Empty identity/model
// fields mean UNKNOWN, not a guess.
type ReconcileRow struct {
	LaneID          string         `json:"lane_id"`
	ExternalID      string         `json:"external_id,omitempty"`
	Branch          string         `json:"branch,omitempty"`
	Project         string         `json:"project,omitempty"`
	Model           string         `json:"model,omitempty"`
	Lease           string         `json:"lease,omitempty"`
	State           string         `json:"state"`
	Class           string         `json:"class"`
	Reason          string         `json:"reason,omitempty"`
	StartedAt       int64          `json:"started_at,omitempty"`
	LastActivityAt  int64          `json:"last_activity_at,omitempty"`
	SettledAt       int64          `json:"settled_at,omitempty"`
	TranscriptBytes int64          `json:"transcript_bytes"`
	Head            string         `json:"head,omitempty"`
	RemoteHead      string         `json:"remote_head,omitempty"`
	RemoteCheckedAt int64          `json:"remote_checked_at,omitempty"`
	RemoteFresh     bool           `json:"remote_fresh"`
	Disposition     string         `json:"disposition,omitempty"`
	DispositionAtMS int64          `json:"disposition_at_ms,omitempty"`
	// DispositionExecuted marks that this pass really executed the
	// disposition (abandon/split: successor enqueued + terminal).
	DispositionExecuted bool `json:"disposition_executed,omitempty"`
	// DispositionSkipped marks visible execution skip this pass.
	DispositionSkipped    bool   `json:"disposition_skipped,omitempty"`
	DispositionSkipReason string `json:"disposition_skip_reason,omitempty"`
	Requeued        bool           `json:"requeued,omitempty"`
	Rating          RatingMaterial `json:"rating"`
	// PromptOnly marks a spawn-cancelled session whose transcript has no
	// agent output (bounded-scan evidence; false also means UNKNOWN when
	// no transcript was scannable).
	PromptOnly bool `json:"prompt_only,omitempty"`
	// PromptOnlyChecked marks that the prompt-only determination was
	// actually made (bounded scan completed). False = UNKNOWN (not
	// eligible, oversize, unreadable); unchecked sessions never enter
	// the prompt-only rate denominator.
	PromptOnlyChecked bool `json:"prompt_only_checked,omitempty"`
}

// LaneReconcileResult is the API/CLI/export read model for one pass.
type LaneReconcileResult struct {
	GeneratedAt int64           `json:"generated_at"`
	Queue       SyncResult      `json:"queue"`
	LegacyQueue SyncResult      `json:"legacy_queue"`
	Sources     []SourceStatus  `json:"sources"`
	Scan        ScanResult      `json:"scan"`
	Rows        []ReconcileRow  `json:"rows"`
	Counts      map[string]int  `json:"counts"`
	Schedule    *ScheduleResult `json:"schedule,omitempty"`
	// TasksReaped counts expired task claims the owner tick reclaimed
	// before materializing tasks (additive; 0 when MaterializeTasks off).
	TasksReaped int `json:"tasks_reaped,omitempty"`
	// SpawnCanary is this pass's spawn health counts over the recent
	// session window, persisted for keeper/main-session reads. Nil when
	// the probe is disabled; Known=false (nil counts) when UNKNOWN.
	SpawnCanary *SpawnCanaryProbe `json:"spawn_canary,omitempty"`
	SpawnGuard  *SpawnGuard       `json:"spawn_guard,omitempty"`
	// FourFail is this pass's four-class + stock verdicts. Nil when off.
	FourFail *FourFailReport `json:"four_fail,omitempty"`
	Errors      []string          `json:"errors,omitempty"`
}

func (o *ReconcileOptions) normalize() {
	if o.Now.IsZero() {
		o.Now = time.Now()
	}
	if o.TranscriptRoot == "" {
		o.TranscriptRoot = DefaultTranscriptRoot()
	}
	if o.InboxRoot == "" {
		o.InboxRoot = DefaultInboxRoot()
	}
	if o.DispatchLedger == "" {
		o.DispatchLedger = dispatch.DefaultLedgerPath()
	}
	if o.TasksPath == "" {
		o.TasksPath = tasklog.DefaultPath()
	}
	if o.CodegDB == "" {
		o.CodegDB = DefaultCodegDBPath()
	}
	if o.StallAfter <= 0 {
		o.StallAfter = DefaultStallAfter
	}
	if o.ZombieAfter <= 0 {
		o.ZombieAfter = lanequeue.DefaultSettleZombieAfter
	}
	if o.SpawnAfter <= 0 {
		o.SpawnAfter = DefaultSpawnAfter
	}
	if o.OversizeBytes <= 0 {
		o.OversizeBytes = DefaultOversizeBytes
	}
	if o.MergeAfter <= 0 {
		o.MergeAfter = DefaultMergeOverdueAfter
	}
	if o.MergeP0After <= 0 {
		o.MergeP0After = DefaultMergeP0After
	}
	if o.GitCacheTTL <= 0 {
		o.GitCacheTTL = DefaultGitCacheTTL
	}
	if o.GitTimeout <= 0 {
		o.GitTimeout = 10 * time.Second
	}
	if o.GitCachePath == "" {
		o.GitCachePath = defaultGitCachePath()
	}
}

// Reconcile runs one pass over the configured sources and writes only to the
// unified bridge DB (the single truth). lane-queue.db, when present, is read
// read-only and reported as deprecated; it is never written.
func (l *Ledger) ReconcileLanes(ctx context.Context, opts ReconcileOptions) (LaneReconcileResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	opts.normalize()
	res := LaneReconcileResult{GeneratedAt: opts.Now.UnixMilli(), Counts: map[string]int{}}
	addSource := func(s SourceStatus) { res.Sources = append(res.Sources, s) }

	if !opts.SkipQueueSync {
		q, err := l.SyncQueueFromUnified(ctx)
		if err != nil {
			res.Errors = append(res.Errors, "queue: "+err.Error())
			addSource(SourceStatus{Name: "lane_queue", Path: l.Path(), Available: false, Reason: err.Error()})
		} else {
			res.Queue = q
			addSource(SourceStatus{Name: "lane_queue", Path: l.Path(), Available: true, Rows: q.Scanned})
		}
	}
	if strings.TrimSpace(opts.LegacyQueueDB) != "" {
		entries, err := QueueEntriesFromLegacyStore(ctx, opts.LegacyQueueDB)
		if err != nil {
			addSource(SourceStatus{Name: "lane_queue_legacy", Path: opts.LegacyQueueDB, Available: false, Reason: err.Error()})
		} else if len(entries) > 0 {
			sr, serr := l.SyncQueue(ctx, entries)
			res.LegacyQueue = sr
			if serr != nil {
				res.Errors = append(res.Errors, "legacy queue: "+serr.Error())
			}
			addSource(SourceStatus{Name: "lane_queue_legacy", Path: opts.LegacyQueueDB, Available: true, Rows: len(entries), Reason: "deprecated read-only compatibility; migrate tickets into lane_queue"})
		} else if _, statErr := os.Stat(opts.LegacyQueueDB); statErr != nil {
			addSource(SourceStatus{Name: "lane_queue_legacy", Path: opts.LegacyQueueDB, Available: false, Reason: "missing; deprecated read-only compatibility (bridge.db is the truth)"})
		} else {
			addSource(SourceStatus{Name: "lane_queue_legacy", Path: opts.LegacyQueueDB, Available: true, Rows: 0, Reason: "deprecated read-only compatibility; empty"})
		}
	}
	dispatchUnavailable := ""
	if !opts.SkipDispatchSync {
		n, err := l.syncDispatchLedger(ctx, opts.DispatchLedger)
		st := SourceStatus{Name: "dispatch_ledger", Path: opts.DispatchLedger, Available: true, Rows: n}
		if err != nil {
			dispatchUnavailable = err.Error()
			st.Available = false
			st.Reason = err.Error()
			res.Errors = append(res.Errors, "dispatch ledger: "+err.Error())
		}
		addSource(st)
	}
	if !opts.SkipTaskSync {
		recs, err := tasklog.Read(opts.TasksPath, 2000)
		st := SourceStatus{Name: "tasks_jsonl", Path: opts.TasksPath, Available: true, Rows: len(recs)}
		if err != nil {
			st.Available = false
			st.Reason = err.Error()
			res.Errors = append(res.Errors, "tasks: "+err.Error())
		} else {
			for _, rec := range recs {
				if strings.TrimSpace(rec.LaneID) == "" {
					continue
				}
				var ev map[string]any
				if code := strings.TrimSpace(rec.ErrorCode); code != "" {
					ev = mergeMap(ev, map[string]any{"task_error_code": truncate(code, 120)})
				}
				if detail := strings.TrimSpace(rec.Error); detail != "" {
					ev = mergeMap(ev, map[string]any{"task_error": truncate(detail, 500)})
				}
				if _, err := l.Register(ctx, RegisterInput{
					LaneID: rec.LaneID, ExternalID: rec.ExternalID, DispatchID: rec.DispatchID,
					Source: "tasks", UpdatedAt: rec.EndedAt, Evidence: ev,
				}); err != nil {
					res.Errors = append(res.Errors, "tasks register "+rec.LaneID+": "+err.Error())
				}
			}
		}
		addSource(st)
	}

	clues := map[string]codegClue{}
	if !opts.SkipCodegSync {
		var st SourceStatus
		clues, st = readCodegClues(ctx, opts.CodegDB, opts.Now)
		addSource(st)
	}

	beforeLanes, _ := l.List(ctx, LaneFilter{Limit: 5000})
	beforeBytes := make(map[string]int64, len(beforeLanes))
	for _, x := range beforeLanes {
		beforeBytes[x.LaneID] = x.HeartbeatBytes
	}
	scan, serr := l.Scan(ctx, ScanOptions{
		Now: opts.Now, TranscriptRoot: opts.TranscriptRoot, InboxRoot: opts.InboxRoot,
		StallAfter: opts.StallAfter, VerifyRemote: opts.VerifyRemote, GitTimeout: opts.GitTimeout,
		DisableSettle: opts.DisableSettle, DisableEvaluate: opts.DisableEvaluate,
	})
	res.Scan = scan
	if serr != nil {
		res.Errors = append(res.Errors, "scan: "+serr.Error())
	}

	lanes, err := l.List(ctx, LaneFilter{Limit: 5000})
	if err != nil {
		return res, err
	}
	index := indexTranscripts(opts.TranscriptRoot)
	opts.spawnCancelledStreak = l.trailingSpawnCancelledStreak(lanes, index, opts)
	var cache *gitHeadCache
	if opts.VerifyRemote {
		cache = loadGitHeadCache(opts.GitCachePath, opts.GitCacheTTL)
	}
	for _, lane := range lanes {
		row, e := l.reconcileLane(ctx, lane, index, clues, opts, cache, beforeBytes, &res)
		if e != nil {
			res.Errors = append(res.Errors, "lane "+lane.LaneID+": "+e.Error())
		}
		res.Rows = append(res.Rows, row)
	}
	sort.Slice(res.Rows, func(i, j int) bool {
		if res.Rows[i].Class != res.Rows[j].Class {
			return res.Rows[i].Class < res.Rows[j].Class
		}
		return res.Rows[i].LaneID < res.Rows[j].LaneID
	})
	res.Counts = deriveCountsFromRows(res.Rows)
	if opts.MaterializeSpawnCanary && !spawnCanaryProbeDisabled() {
		probe := ComputeSpawnCanary(spawnCanarySamplesFromRows(res.Rows, opts.Now.UnixMilli()),
			opts.SpawnCanaryWindow, opts.Now.UnixMilli())
		if dispatchUnavailable != "" {
			probe.MarkPartial("dispatch_ledger unavailable: " + dispatchUnavailable)
		}
		if len(lanes) >= 5000 {
			probe.MarkPartial("lane List truncated at 5000; window may miss sessions")
		}
		res.SpawnCanary = &probe
		if err := l.WriteSpawnCanary(ctx, probe); err != nil {
			res.Errors = append(res.Errors, "spawn canary probe: "+err.Error())
		}
	}
	if opts.MaterializeSpawnGuard && !spawnGuardDisabled() {
		probe := SpawnCanaryProbe{Reason: "canary not materialized this pass", WindowN: opts.SpawnCanaryWindow}
		if res.SpawnCanary != nil {
			probe = *res.SpawnCanary
		} else if latest, lerr := l.LatestSpawnCanary(ctx); lerr == nil {
			probe = latest
		}
		succ, serr := l.successorCounts(ctx)
		guard := ComputeSpawnGuard(probe, terminalZeroStreak(res.Rows, probe.WindowN), succ, opts.Now.UnixMilli())
		if serr != nil {
			guard.Verdict = "UNKNOWN"
			guard.Reasons = append(guard.Reasons, "successor counts unavailable: "+serr.Error())
		}
		res.SpawnGuard = &guard
		if err := l.WriteSpawnGuard(ctx, guard); err != nil {
			res.Errors = append(res.Errors, "spawn guard: "+err.Error())
		}
	}
	if opts.MaterializeFourFail && !fourFailDisabled() {
		rep := ComputeFourFail(res.Rows, opts.Now.UnixMilli(), DefaultFourFailStaleHours)
		res.FourFail = &rep
		if err := l.WriteFourFail(ctx, rep); err != nil {
			res.Errors = append(res.Errors, "four-fail: "+err.Error())
		}
	}
	if opts.MaterializeQueueBindings {
		res.Errors = append(res.Errors, l.materializeQueueBindings(ctx, opts, lanes, res.Rows)...)
	}
	if opts.MaterializePipeline {
		res.Errors = append(res.Errors, l.materializePipeline(ctx, opts, lanes)...)
	}
	if opts.MaterializeTasks {
		reaped, taskErrs := l.materializeTasks(ctx, opts, lanes)
		res.TasksReaped = reaped
		res.Errors = append(res.Errors, taskErrs...)
	}
	if opts.Schedule != nil {
		sched := *opts.Schedule
		if sched.Now.IsZero() {
			sched.Now = opts.Now
		}
		sr, serr := l.RunScheduler(ctx, sched, opts.DispatchLedger)
		res.Schedule = &sr
		if serr != nil {
			res.Errors = append(res.Errors, "schedule: "+serr.Error())
		}
	}
	return res, nil
}

func (l *Ledger) syncDispatchLedger(ctx context.Context, path string) (int, error) {
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	defer f.Close()
	type latest struct {
		dispatchID, externalID, laneID, branch string
		at                                     int64
	}
	seen := map[string]latest{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64<<10), 4<<20)
	n := 0
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var e dispatch.Event
		if json.Unmarshal([]byte(line), &e) != nil {
			continue
		}
		n++
		laneID := strings.TrimSpace(e.LaneID)
		if laneID == "" || strings.TrimSpace(e.DispatchID) == "" {
			continue
		}
		k := e.DispatchID
		if prev, ok := seen[k]; !ok || e.TsMS >= prev.at {
			seen[k] = latest{dispatchID: e.DispatchID, externalID: e.ExternalID, laneID: laneID, at: e.TsMS}
		}
	}
	if err := sc.Err(); err != nil {
		return n, err
	}
	for _, v := range seen {
		if _, err := l.Register(ctx, RegisterInput{
			LaneID: v.laneID, DispatchID: v.dispatchID, ExternalID: v.externalID,
			Source: "dispatch", DispatchedAt: v.at,
		}); err != nil {
			return n, err
		}
	}
	return n, nil
}

type codegClue struct {
	ID         string
	ExternalID string
	Title      string
	Folder     string
	Model      string
	Status     string
	UpdatedAt  int64
}

// readCodegClues reads the codeg conversation table read-only. It is a clue
// source only: empty model/branch stays UNKNOWN and is never derived from title.
func readCodegClues(ctx context.Context, path string, now time.Time) (map[string]codegClue, SourceStatus) {
	st := SourceStatus{Name: "codeg_db", Path: path}
	out := map[string]codegClue{}
	if strings.TrimSpace(path) == "" {
		st.Reason = "no codeg db configured"
		return out, st
	}
	if fi, err := os.Stat(path); err != nil || fi.IsDir() {
		st.Reason = "codeg db missing"
		return out, st
	}
	db, err := sql.Open("sqlite", "file:"+strings.ReplaceAll(path, "?", "%3f")+"?mode=ro")
	if err != nil {
		st.Reason = err.Error()
		return out, st
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	table, colList, err := findCodegTable(ctx, db)
	if err != nil {
		st.Reason = err.Error()
		return out, st
	}
	if table == "" {
		st.Reason = "codeg conversations table missing"
		return out, st
	}
	cols := make(map[string]bool, len(colList))
	for _, c := range colList {
		cols[strings.ToLower(c)] = true
	}
	has := func(c string) bool { return cols[c] }
	sel := []string{"''", "''", "''", "''", "''", "''", "0"}
	if has("id") {
		sel[0] = "COALESCE(id,'')"
	}
	if has("external_id") {
		sel[1] = "COALESCE(external_id,'')"
	}
	if has("title") {
		sel[2] = "COALESCE(title,'')"
	}
	if has("folder") {
		sel[3] = "COALESCE(folder,'')"
	} else if has("cwd") {
		sel[3] = "COALESCE(cwd,'')"
	}
	if has("model") {
		sel[4] = "COALESCE(model,'')"
	}
	if has("status") {
		sel[5] = "COALESCE(status,'')"
	}
	if has("updated_at") {
		sel[6] = "COALESCE(updated_at,0)"
	}
	rows, err := db.QueryContext(ctx, `SELECT `+strings.Join(sel, ",")+` FROM `+quoteIdent(table)+` ORDER BY rowid DESC LIMIT 5000`)
	if err != nil {
		st.Reason = err.Error()
		return out, st
	}
	defer rows.Close()
	for rows.Next() {
		var c codegClue
		if err := rows.Scan(&c.ID, &c.ExternalID, &c.Title, &c.Folder, &c.Model, &c.Status, &c.UpdatedAt); err != nil {
			st.Reason = err.Error()
			return out, st
		}
		if c.ID != "" {
			out[c.ID] = c
		}
		if c.ExternalID != "" {
			out[c.ExternalID] = c
		}
		st.Rows++
	}
	if err := rows.Err(); err != nil {
		st.Reason = err.Error()
		return out, st
	}
	st.Available = true
	if st.Rows > 0 {
		st.FreshnessMS = now.UnixMilli()
	}
	return out, st
}

func quoteIdent(s string) string { return `"` + strings.ReplaceAll(s, `"`, `""`) + `"` }

func (l *Ledger) reconcileLane(ctx context.Context, lane Lane, index map[string]string, clues map[string]codegClue, opts ReconcileOptions, cache *gitHeadCache, beforeBytes map[string]int64, res *LaneReconcileResult) (ReconcileRow, error) {
	nowMS := opts.Now.UnixMilli()
	row := ReconcileRow{
		LaneID: lane.LaneID, ExternalID: lane.ExternalID, Branch: lane.Branch,
		Project: firstNonEmpty(lane.Repo, lane.Folder), Model: lane.Model,
		Lease: laneMetadataString(lane, "lease_host", "lease"),
		State: lane.State, StartedAt: firstNonZero(lane.DispatchedAt, lane.QueuedAt, lane.CreatedAt),
		LastActivityAt: firstNonZero(lane.LastProgressAt, lane.HeartbeatAt, lane.UpdatedAt),
		SettledAt:      lane.SettledAt, TranscriptBytes: lane.HeartbeatBytes, Head: lane.Head,
	}
	row.Rating = RatingMaterial{
		DurationMS:      durationMS(row.StartedAt, firstNonZero(lane.FinishedAt, lane.SettledAt, nowMS)),
		TranscriptBytes: lane.HeartbeatBytes, Checkpoints: lane.CheckpointCount,
		Delivered: lane.State == StateMerged || lane.State == StateDeployed,
	}
	if cache != nil && strings.TrimSpace(lane.Branch) != "" && strings.TrimSpace(lane.Repo) != "" {
		if h, at, fresh, err := cache.head(ctx, lane.Repo, lane.Branch, opts.GitTimeout); err == nil {
			row.RemoteHead, row.RemoteCheckedAt, row.RemoteFresh = h, at, fresh
		} else {
			row.Rating.Delivered = false // remote unverifiable: UNKNOWN, not PASS
		}
	}
	if clue, ok := clues[firstNonEmpty(lane.ExternalID, lane.SessionID, lane.LaneID)]; ok {
		if row.Project == "" {
			row.Project = clue.Folder
		}
		if row.Model == "" && strings.TrimSpace(clue.Model) != "" {
			row.Model = clue.Model
		}
	}

	trPath := l.laneTranscriptPath(opts.TranscriptRoot, index, lane)
	var tail lanequeue.TailEvidence
	tailOK := false
	if trPath != "" {
		if ev, err := lanequeue.InspectTranscriptTail(trPath, DefaultTailBytes); err == nil {
			tail, tailOK = ev, true
		}
	}
	size := lane.HeartbeatBytes
	mtime := lane.HeartbeatMtime
	if trPath != "" {
		if fi, err := os.Stat(trPath); err == nil {
			size, mtime = fi.Size(), fi.ModTime().UnixMilli()
		}
	}
	row.TranscriptBytes = size
	stopped := nowMS - firstNonZero(mtime, lane.LastProgressAt, lane.HeartbeatAt, lane.UpdatedAt)
	if stopped < 0 {
		stopped = 0
	}

	prevBytes := beforeBytes[lane.LaneID]
	if lane.HeartbeatLive && prevBytes < size {
		prevBytes = size - 1 // Scan already consumed the growth; keep the live evidence
	}
	// A terminal abandoned lane whose transcript never produced agent
	// output (prompt-only, e.g. cancelled after queue exhaustion) is a
	// spawn that never ran, even though it has an external id and a
	// transcript. The bounded scan is the evidence; operator cancels
	// with agent output stay terminal.
	promptOnly, promptOnlyChecked := false, false
	if trPath != "" && CanonicalState(lane.State) == StateAbandoned &&
		(spawnCancellationEvidence(lane) || spawnCancelledText(lane)) {
		promptOnly, promptOnlyChecked = transcriptPromptOnlyChecked(trPath)
	}
	class, reason, wantState, failure := classifyLaneFull(lane, tail, tailOK, trPath != "", promptOnly, prevBytes, size, stopped, nowMS, opts)
	row.Class, row.Reason = class, reason
	row.PromptOnly = promptOnly
	row.PromptOnlyChecked = promptOnlyChecked
	if failure != "" {
		row.State = firstNonEmpty(wantState, row.State)
	}
	if wantState != "" && wantState != CanonicalState(lane.State) && !isTerminalLaneState(lane.State) {
		_, err := l.Register(ctx, RegisterInput{LaneID: lane.LaneID, State: wantState, UpdatedAt: nowMS})
		if err != nil {
			row.Reason = reason + "; transition rejected: " + err.Error()
			_, _ = l.AppendLaneEvent(ctx, LaneEvent{
				LaneID: lane.LaneID, Kind: "illegal_transition", FromState: lane.State, ToState: wantState,
				Source: "reconciler", ExternalID: lane.ExternalID, Reason: err.Error(),
				Payload: map[string]any{"class": class, "reason": reason},
			})
		}
	}
	if _, err := l.touchLane(ctx, lane.LaneID, func(x *Lane) error {
		if failure != "" && failure != lane.FailureClass {
			x.FailureClass = failure
			x.LastError = truncate(reason, 1000)
		}
		x.Evidence = mergeMap(x.Evidence, map[string]any{
			"reconcile_class": class, "reconcile_reason": reason, "reconcile_at_ms": nowMS,
		})
		return nil
	}); err != nil {
		res.Errors = append(res.Errors, "lane "+lane.LaneID+" reconcile evidence: "+err.Error())
	}
	// Persist first, execute second; execute hook outside
	// persistDisposition so retries are not swallowed. Guard/streak
	// semantics unchanged: original lane transitions once, split legs
	// are successor tickets not spawn samples (no streak double-count).
	action := dispositionForClass(class)
	execClass := class
	persisted := false
	if action != "" {
		persistedAction, at, derr := l.persistDisposition(ctx, lane, class, action, nowMS)
		if derr != nil {
			res.Errors = append(res.Errors, "lane "+lane.LaneID+" disposition: "+derr.Error())
		} else {
			action, persisted = persistedAction, true
			row.Disposition, row.DispositionAtMS = action, at
		}
	} else if class == "terminal" && CanonicalState(lane.State) == StateAbandoned &&
		evidenceString(lane.Evidence, "disposition") == "abandon" {
		action, persisted = "abandon", true
		execClass = firstNonEmpty(evidenceString(lane.Evidence, "disposition_class"), class)
		row.Disposition = action
		row.DispositionAtMS = evidenceInt64(lane.Evidence, "disposition_at_ms")
	}
	if action != "" && persisted {
		outcome, eerr := l.executeDisposition(ctx, lane, execClass, action, reason, stopped, opts.ZombieAfter, nowMS)
		if eerr != nil {
			res.Errors = append(res.Errors, "lane "+lane.LaneID+" disposition execute: "+eerr.Error())
		} else {
			row.DispositionExecuted = outcome.executed
			row.DispositionSkipped = outcome.skipped
			row.DispositionSkipReason = outcome.skipReason
			if outcome.requeued {
				row.Requeued = true
			}
			if outcome.executed {
				row.State = StateAbandoned
			}
		}
	}
	if class == "spawn_no_ext" {
		var requeued bool
		var qerr error
		if isTerminalLaneState(lane.State) {
			requeued, qerr = l.requeueSpawnCancelled(ctx, lane, reason, nowMS, opts.spawnCancelledStreak)
		} else {
			requeued, qerr = l.requeueSpawnNoExt(ctx, lane, reason, nowMS)
		}
		if qerr != nil {
			res.Errors = append(res.Errors, "lane "+lane.LaneID+" requeue: "+qerr.Error())
		} else {
			row.Requeued = requeued
		}
	}
	// SPAWN-PARKED ④b: PARKED evidence 在但 successor 未入 (崩溃中间态 /
	// prompt_ref 后到) 时 tick 补入; 已入队则 requeueParked 内部短路。
	// lane 快照可能已被本轮 classify 改状态, 补入前重读最新行。
	if evidenceBool(lane.Evidence, "parked_successor_requested") &&
		evidenceString(lane.Evidence, "parked_successor_status") != "enqueued" {
		if fresh, gerr := l.Get(ctx, lane.LaneID); gerr == nil {
			if rq, qerr := l.requeueParked(ctx, fresh, nowMS); qerr != nil {
				res.Errors = append(res.Errors, "lane "+lane.LaneID+" parked requeue: "+qerr.Error())
			} else if rq {
				row.Requeued = true
			}
		}
	}
	if class == "live" && isTerminalLaneState(lane.State) {
		_, _ = l.AppendLaneEvent(ctx, LaneEvent{
			LaneID: lane.LaneID, Kind: "activity_after_terminal", FromState: lane.State, ToState: lane.State,
			Source: "reconciler", ExternalID: lane.ExternalID,
			Reason: "transcript grew after terminal state; never killed, recorded only",
		})
	}
	return row, nil
}

func classifyLane(l Lane, tail lanequeue.TailEvidence, tailOK bool, size, stopped int64, nowMS int64, opts ReconcileOptions) (class, reason, wantState, failure string) {
	return classifyLaneWithPrev(l, tail, tailOK, strings.TrimSpace(l.TranscriptPath) != "", l.HeartbeatBytes, size, stopped, nowMS, opts)
}

func classifyLaneWithPrev(l Lane, tail lanequeue.TailEvidence, tailOK, hasTranscript bool, prevBytes, size, stopped int64, nowMS int64, opts ReconcileOptions) (class, reason, wantState, failure string) {
	return classifyLaneFull(l, tail, tailOK, hasTranscript, false, prevBytes, size, stopped, nowMS, opts)
}

func classifyLaneFull(l Lane, tail lanequeue.TailEvidence, tailOK, hasTranscript, promptOnly bool, prevBytes, size, stopped int64, nowMS int64, opts ReconcileOptions) (class, reason, wantState, failure string) {
	state := CanonicalState(l.State)
	terminal := isTerminalLaneState(state)
	latest := firstNonZero(l.DispatchedAt, l.QueuedAt, l.CreatedAt)
	latest = maxInt64(latest, l.LastProgressAt)
	latest = maxInt64(latest, l.HeartbeatAt)
	age := nowMS - latest
	if age < 0 {
		age = 0
	}
	oversize := opts.OversizeBytes
	if oversize <= 0 {
		oversize = DefaultOversizeBytes
	}
	if !terminal && size >= oversize {
		return "oversize", fmt.Sprintf("transcript bytes %d >= %d", size, oversize), "", "oversize"
	}
	if terminal && state == StateAbandoned && hasTranscript && promptOnly &&
		(spawnCancellationEvidence(l) || spawnCancelledText(l)) {
		// Decisive over first-observation transcript growth: the session
		// was cancelled before producing any agent output (8554-8563
		// queue-exhaustion shape, and the bare-cancelled ACP shape where
		// the bounded prompt-only scan is the only evidence), so a
		// successor must be requeued via the spawn-cancelled path
		// instead of reporting live/terminal. Bare cancelled without a
		// prompt-only transcript never reaches here.
		summary := spawnCancellationSummary(l)
		if summary == "" {
			summary = "cancelled prompt-only"
		}
		return "spawn_no_ext", fmt.Sprintf("spawn cancelled prompt-only, no agent output: %s", truncate(summary, 200)), "", "spawn_no_ext"
	}
	if size > prevBytes && size > 0 {
		return "live", fmt.Sprintf("transcript bytes %d->%d (growth overrides DB status)", prevBytes, size), StateRunning, ""
	}
	if !terminal && leaseMigrationTerminal(l) {
		return "lease_migration_terminal", fmt.Sprintf("terminal lease migration: %s", firstNonEmpty(l.LastError, l.FailureClass)), "", "lease_migration_terminal"
	}
	if !terminal && !hasTranscript && strings.TrimSpace(l.ExternalID) == "" && size == 0 &&
		(state == StateQueued || state == StateDispatching) && age >= opts.SpawnAfter.Milliseconds() {
		return "spawn_no_ext", fmt.Sprintf("no external id/transcript after %s", opts.SpawnAfter), "", "spawn_no_ext"
	}
	if terminal && state == StateAbandoned && !hasTranscript && strings.TrimSpace(l.ExternalID) == "" &&
		size == 0 && spawnCancellationEvidence(l) {
		return "spawn_no_ext", fmt.Sprintf("spawn cancelled before external id/transcript: %s", truncate(spawnCancellationSummary(l), 200)), "", "spawn_no_ext"
	}
	if tailOK && tail.GatewayInterrupted && !terminal {
		return "gateway_504_429", fmt.Sprintf("upstream gateway interruption stop=%q error=%q status=%d", tail.StopReason, tail.StopError, tail.StopStatus), "", "gateway_504_429"
	}
	if tailOK && tail.RepeatedToolCalls >= 3 && !terminal {
		return "repetition", fmt.Sprintf("repeated identical tool call %d times (%s)", tail.RepeatedToolCalls, truncate(tail.RepeatedTool, 160)), StateStalled, "repetition"
	}
	if tailOK && tail.Silent && !terminal {
		return "silent_length", fmt.Sprintf("turn_end stop=%q tool=%t text_after_tool=%d", tail.StopReason, tail.HasTool, tail.TextAfterTool), StateStalled, "silent_length"
	}
	if !terminal && stopped >= opts.ZombieAfter.Milliseconds() {
		return "stall_zombie", fmt.Sprintf("stall_zombie: no transcript/heartbeat for %s (zombie>=%s)", time.Duration(stopped)*time.Millisecond, opts.ZombieAfter), StateStalled, "stall_zombie"
	}
	if !terminal && stopped >= opts.StallAfter.Milliseconds() {
		return "stall_zombie", fmt.Sprintf("stall_zombie: no transcript/heartbeat for %s (stalled>=%s)", time.Duration(stopped)*time.Millisecond, opts.StallAfter), StateStalled, "stall_zombie"
	}
	if (state == StateSettled || state == StateMerged) && l.SettledAt > 0 && !isDeliveredState(state) {
		over := nowMS - l.SettledAt
		if over >= opts.MergeP0After.Milliseconds() {
			return "merge_overdue_p0", fmt.Sprintf("settled %s ago without merge/deploy (P0>=%s)", time.Duration(over)*time.Millisecond, opts.MergeP0After), "", "merge_overdue_p0"
		}
		if over >= opts.MergeAfter.Milliseconds() {
			return "merge_overdue", fmt.Sprintf("settled %s ago without merge/deploy (>=%s)", time.Duration(over)*time.Millisecond, opts.MergeAfter), "", "merge_overdue"
		}
	}
	if terminal {
		return "terminal", "terminal state", "", ""
	}
	return "unknown", "no decisive evidence", "", ""
}

func leaseMigrationTerminal(l Lane) bool {
	if normalizeFailureClass(l.FailureClass) == "migration_exhausted" {
		return true
	}
	text := strings.ToLower(l.FailureClass + " " + l.LastError)
	if v, ok := l.Evidence["blocked_summary"].(string); ok {
		text += " " + strings.ToLower(v)
	}
	return strings.Contains(text, "migration_exhausted") ||
		strings.Contains(text, "migrate-exhausted") ||
		strings.Contains(text, "no alternative lease")
}

// dispositionForClass maps the three stopped classes to the frozen SLA
// dispositions. Only stopped lanes carry a disposition; other interruption
// classes are terminals/transients with their own recovery path.
func dispositionForClass(class string) string {
	switch class {
	case "silent_length":
		return "resume"
	case "repetition":
		return "split_race"
	case "stall_zombie":
		return "abandon"
	}
	return ""
}

func evidenceInt64(m map[string]any, key string) int64 {
	if m == nil {
		return 0
	}
	switch v := m[key].(type) {
	case int64:
		return v
	case int:
		return int64(v)
	case float64:
		return int64(v)
	case json.Number:
		n, _ := v.Int64()
		return n
	}
	return 0
}

func (l *Ledger) persistDisposition(ctx context.Context, lane Lane, class, action string, nowMS int64) (string, int64, error) {
	if existing, _ := lane.Evidence["disposition"].(string); existing == action {
		if at := evidenceInt64(lane.Evidence, "disposition_at_ms"); at > 0 {
			return action, at, nil
		}
	}
	if _, err := l.touchLane(ctx, lane.LaneID, func(x *Lane) error {
		x.Evidence = mergeMap(x.Evidence, map[string]any{
			"disposition": action, "disposition_at_ms": nowMS,
			"disposition_class": class,
		})
		return nil
	}); err != nil {
		return "", 0, err
	}
	_, err := l.AppendLaneEvent(ctx, LaneEvent{
		LaneID: lane.LaneID, Kind: "disposition", FromState: lane.State, ToState: lane.State,
		Source: "reconciler", ExternalID: lane.ExternalID,
		Reason: "stopped class " + class + " -> " + action,
		Payload: map[string]any{
			"action": action, "disposition": action, "class": class,
			"disposition_at_ms": nowMS,
		},
		CreatedAt: nowMS,
	})
	if err != nil {
		return "", 0, err
	}
	return action, nowMS, nil
}

func (l *Ledger) requeueSpawnNoExt(ctx context.Context, lane Lane, reason string, nowMS int64) (bool, error) {
	var queued int
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT count(*) FROM lane_queue WHERE lane_id=? AND state='queued'`, lane.LaneID).Scan(&queued); err != nil {
		return false, err
	}
	if queued > 0 {
		return false, nil
	}
	promptRef := l.lanePromptRef(ctx, lane)
	payload, _ := json.Marshal(map[string]any{
		"reason": "spawn_no_ext", "class": "spawn_no_ext", "detail": reason,
		"lane_id": lane.LaneID, "prompt_ref": promptRef,
	})
	_, _, err := l.store.EnqueueLane(ctx, bridgedb.LaneEnqueueInput{
		DispatchID: fmt.Sprintf("spawn-requeue:%s:%d", lane.LaneID, nowMS),
		LaneID:     lane.LaneID, AgentType: "lane", WorkingDir: lane.Folder,
		PromptRef:   promptRef,
		PayloadJSON: string(payload), MaxAttempts: 5,
	})
	if err != nil {
		return false, err
	}
	return true, nil
}

// spawnCancellationEvidence recognizes a spawn that was cancelled/abandoned
// before it ever produced an external id or transcript. Generic operator
// abandons deliberately do not match and stay terminal.
func spawnCancellationEvidence(l Lane) bool {
	return spawnCancellationSummary(l) != ""
}

// spawnCancellationCodes is the structured error_code allowlist for a
// spawn that died before/at ACP dispatch (immediate cancelled, no agent
// output). Matching is exact (after -/space -> _ normalisation) against
// structured fields only, so a code merely mentioned in free text (an
// operator note) does not trigger a requeue; the substring table below
// remains the fallback for the historical free-text shapes.
var spawnCancellationCodes = map[string]bool{
	"coldstart_timeout": true, "spawn_budget_exhausted": true,
	"agent_probe_failed": true, "checkout_not_ready": true,
	"capability_unavailable": true, "spawn_candidate_unavailable": true,
	"no_available_backend": true, "all_backends_unavailable": true,
	"deferred_bind_failed": true, "adapter_start_failed": true,
	"connect_failed": true, "backend_unavailable": true,
	// Existing needle codes in structured form.
	"dispatch_repo_probe_failed": true, "repo_probe_failed": true,
	"spawn_cancelled": true, "spawn_no_ext": true,
	"queue_exhausted": true, "prompt_only": true,
}

func normalizeSpawnCode(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.ReplaceAll(s, "-", "_")
	return strings.ReplaceAll(s, " ", "_")
}

// spawnCancelledText reports a bare cancelled marker. It is never
// sufficient alone: it only arms the prompt-only transcript scan, and
// the bounded no-agent-output verdict decides.
func spawnCancelledText(l Lane) bool {
	text := strings.ToLower(strings.Join([]string{
		l.FailureClass, l.LastError,
		evidenceString(l.Evidence, "task_error"),
		evidenceString(l.Evidence, "settle_reason"),
	}, " "))
	return strings.Contains(text, "cancelled") || strings.Contains(text, "canceled") ||
		strings.Contains(text, "取消")
}

func spawnCancellationSummary(l Lane) string {
	for _, code := range []string{
		evidenceString(l.Evidence, "task_error_code"),
		evidenceString(l.Evidence, "error_code"),
		l.FailureClass,
	} {
		if n := normalizeSpawnCode(code); spawnCancellationCodes[n] {
			return n
		}
	}
	text := strings.ToLower(strings.Join([]string{
		l.FailureClass, l.LastError,
		evidenceString(l.Evidence, "task_error_code"),
		evidenceString(l.Evidence, "task_error"),
		evidenceString(l.Evidence, "blocked_summary"),
		evidenceString(l.Evidence, "settle_reason"),
	}, " "))
	needles := []string{
		"dispatch_repo_probe_failed", "repo_probe_failed", "repo probe failed",
		"spawn_cancelled", "spawn cancelled", "spawn_no_ext",
		"cancelled before spawn", "cancel before spawn", "spawn 取消", "spawn取消",
		"派发 capability 仓库探测失败",
		// Queue-exhaustion / prompt-only cancellation (8554-8563): the
		// session existed but never produced agent output. Generic
		// "cancelled" deliberately does not match, so operator cancels
		// stay terminal unless the transcript is also prompt-only.
		"queue_exhausted", "queue exhausted", "排队耗尽",
		"prompt-only", "prompt_only", "prompt only",
	}
	for _, n := range needles {
		if strings.Contains(text, n) {
			return firstNonEmpty(evidenceString(l.Evidence, "task_error_code"), strings.TrimSpace(l.LastError), l.FailureClass)
		}
	}
	return ""
}

// lanePromptRef resolves the prompt reference a successor ticket must carry
// (the dispatch sink rejects tickets without prompt/prompt_ref). Lane has no
// PromptRef field: SyncQueue mirrors the ticket's prompt_ref into lane
// metadata, and the original lane_queue ticket is the fallback source.
func (l *Ledger) lanePromptRef(ctx context.Context, lane Lane) string {
	if ref := strings.TrimSpace(laneMetadataString(lane, "prompt_ref")); ref != "" {
		return ref
	}
	if ref := strings.TrimSpace(evidenceString(lane.Evidence, "prompt_ref")); ref != "" {
		return ref
	}
	var ref string
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT prompt_ref FROM lane_queue WHERE lane_id=? AND prompt_ref<>''
		 ORDER BY enqueued_at DESC, ticket_id DESC LIMIT 1`, lane.LaneID).Scan(&ref); err != nil {
		return ""
	}
	return strings.TrimSpace(ref)
}

// transcriptAgentKinds is the needle table: discriminator values that
// prove a session produced agent output.
var transcriptAgentKinds = map[string]bool{
	"agent_message_chunk": true,
	"agent_thought_chunk": true,
	"tool_call":           true,
	"tool_call_update":    true,
}

// transcriptAgentNeedles is the quoted form scanned for in slices of an
// oversize record whose prefix carries no decisive discriminator.
var transcriptAgentNeedles = [][]byte{
	[]byte(`"agent_message_chunk"`),
	[]byte(`"agent_thought_chunk"`),
	[]byte(`"tool_call"`),
	[]byte(`"tool_call_update"`),
}

const (
	// transcriptScanSliceBytes is the ReadSlice fragment size; the scan
	// never holds more than one slice plus one bounded line buffer.
	transcriptScanSliceBytes = 64 << 10
	// transcriptMaxLineBytes bounds the line buffer assembled for exact
	// JSON discriminator parsing (the old scanner's per-line cap).
	// Longer records are decided from their prefix plus slice scanning,
	// never assembled whole.
	transcriptMaxLineBytes = 4 << 20
	// transcriptPrefixBytes bounds the record prefix examined for a
	// decisive discriminator on oversize records. ACP records carry
	// sessionUpdate/kind in the header, well inside this window; a
	// discriminator beyond it falls back to quoted-needle slice
	// scanning, which errs conservative (false).
	transcriptPrefixBytes = 64 << 10
	// promptOnlyCacheMax bounds the verdict cache; a full cache is
	// cleared rather than grown (verdicts are cheap to recompute and
	// the working set is the abandoned-session set of one pass).
	promptOnlyCacheMax = 4096
)

// promptOnlyVerdict caches one scan verdict. Reconcile runs every 60s
// and would otherwise rescan a large unchanged transcript each pass;
// path+size+mtime identity makes a hit exact for an unchanged file, and
// any growth or rewrite rescans.
type promptOnlyVerdict struct {
	size      int64
	mtimeNano int64
	verdict   bool
	checked   bool
}

var promptOnlyCache = struct {
	sync.Mutex
	m map[string]promptOnlyVerdict
}{m: map[string]promptOnlyVerdict{}}

// transcriptPromptOnly reports whether a transcript contains no agent
// output at all: no agent text/thought chunk and no tool call. The scan
// streams in bounded slices with no total-size cap, so a large
// prompt-only transcript (many records, or one giant user_message_chunk
// record) is still decidable. An unreadable, empty, or truncated
// transcript is UNKNOWN and returns false so it can never trigger a
// requeue on missing evidence; a true verdict is only reached after
// reading to EOF (which also validates a .gz stream's checksum).
func transcriptPromptOnly(path string) bool {
	po, _ := transcriptPromptOnlyChecked(path)
	return po
}

// transcriptPromptOnlyChecked: tri-state over streaming unlimited scan;
// checked=false UNKNOWN, excluded from prompt-only denominator.
func transcriptPromptOnlyChecked(path string) (bool, bool) {
	fi, err := os.Stat(path)
	if err != nil {
		return false, false
	}
	promptOnlyCache.Lock()
	if v, ok := promptOnlyCache.m[path]; ok && v.size == fi.Size() && v.mtimeNano == fi.ModTime().UnixNano() {
		promptOnlyCache.Unlock()
		return v.verdict, v.checked
	}
	promptOnlyCache.Unlock()

	verdict, checked := scanTranscriptPromptOnly(path)

	// Cache only if the file stood still during the scan.
	if fi2, err := os.Stat(path); err == nil && fi2.Size() == fi.Size() && fi2.ModTime().UnixNano() == fi.ModTime().UnixNano() {
		promptOnlyCache.Lock()
		if len(promptOnlyCache.m) >= promptOnlyCacheMax {
			promptOnlyCache.m = map[string]promptOnlyVerdict{}
		}
		promptOnlyCache.m[path] = promptOnlyVerdict{size: fi.Size(), mtimeNano: fi.ModTime().UnixNano(), verdict: verdict, checked: checked}
		promptOnlyCache.Unlock()
	}
	return verdict, checked
}

func scanTranscriptPromptOnly(path string) (bool, bool) {
	f, err := os.Open(path)
	if err != nil {
		return false, false
	}
	defer f.Close()
	var r io.Reader = f
	if strings.HasSuffix(path, ".gz") {
		zr, err := gzip.NewReader(f)
		if err != nil {
			return false, false
		}
		defer zr.Close()
		r = zr
	}
	br := bufio.NewReaderSize(r, transcriptScanSliceBytes)
	lines := 0
	var lineBuf []byte
	for {
		lineBuf = lineBuf[:0]
		oversize := false
		discard := false // oversize record decided non-agent from its prefix
		var needles *transcriptNeedleScanner
		objectKnown, objectLine := false, false
		lineHasBytes := false
		for {
			frag, rerr := br.ReadSlice('\n')
			if rerr != nil && rerr != bufio.ErrBufferFull && rerr != io.EOF {
				return false, false
			}
			if len(frag) > 0 {
				lineHasBytes = true
			}
			if !objectKnown {
				for _, b := range frag {
					if b == ' ' || b == '\t' || b == '\r' || b == '\n' {
						continue
					}
					objectKnown, objectLine = true, b == '{'
					break
				}
			}
			switch {
			case discard:
				// Prefix-decisive non-agent record: drop slices unread.
			case needles != nil:
				if needles.feed(frag) {
					return false, true
				}
			case !oversize && len(lineBuf)+len(frag) <= transcriptMaxLineBytes:
				lineBuf = append(lineBuf, frag...)
			case !oversize:
				// The record outgrows the exact-parse buffer. Decide
				// from its prefix; without a decisive discriminator,
				// slice-scan the buffered head and the rest for
				// quoted agent needles. A known non-object line is
				// noise the exact path would skip, so drop it.
				oversize = true
				if objectLine || !objectKnown {
					agent, decisive := transcriptPrefixDiscriminators(lineBuf)
					if agent {
						return false, true
					}
					if decisive && objectLine {
						discard = true
					} else {
						needles = &transcriptNeedleScanner{}
						if needles.feed(lineBuf) || needles.feed(frag) {
							return false, true
						}
					}
				}
				lineBuf = lineBuf[:0]
			}
			if rerr == bufio.ErrBufferFull {
				continue
			}
			// End of line (rerr == nil) or end of stream (io.EOF).
			if lineHasBytes && objectLine {
				lines++
				if !oversize {
					var obj map[string]any
					if json.Unmarshal(bytes.TrimSpace(lineBuf), &obj) == nil {
						for _, kind := range transcriptKinds(obj) {
							if transcriptAgentKinds[kind] {
								return false, true
							}
						}
					}
				}
			}
			if rerr == io.EOF {
				return lines > 0, lines > 0
			}
			break
		}
	}
}

// transcriptPrefixDiscriminators extracts discriminator values from the
// first transcriptPrefixBytes of an oversize record, at the same JSON
// paths transcriptKinds reads (root, p, update, params.update). It
// reports whether an agent needle is present and whether a decisive
// non-agent discriminator was found. The generic wrapper k="update" is
// not decisive: the sessionUpdate it wraps decides. Tokenising the
// bounded prefix (instead of substring search) keeps discriminator
// text quoted inside prompt content from deciding the record; a
// discriminator split by the prefix boundary simply yields no decisive
// verdict and the caller falls back to needle scanning.
func transcriptPrefixDiscriminators(line []byte) (agent, decisive bool) {
	prefix := line
	if len(prefix) > transcriptPrefixBytes {
		prefix = prefix[:transcriptPrefixBytes]
	}
	type frame struct {
		object     bool
		expectKey  bool
		pendingKey string
		path       string
	}
	var stack []frame
	dec := json.NewDecoder(bytes.NewReader(prefix))
	for {
		tok, err := dec.Token()
		if err != nil {
			return agent, decisive
		}
		switch t := tok.(type) {
		case json.Delim:
			switch t {
			case '{', '[':
				path := ""
				if len(stack) > 0 {
					parent := &stack[len(stack)-1]
					if parent.object {
						if parent.path == "" {
							path = parent.pendingKey
						} else {
							path = parent.path + "." + parent.pendingKey
						}
						parent.expectKey = true
						parent.pendingKey = ""
					} else {
						path = parent.path + "[]"
					}
				}
				stack = append(stack, frame{object: t == '{', expectKey: t == '{', path: path})
			case '}', ']':
				if len(stack) > 0 {
					stack = stack[:len(stack)-1]
				}
			}
		case string:
			if len(stack) == 0 {
				continue
			}
			top := &stack[len(stack)-1]
			if !top.object {
				continue
			}
			if top.expectKey {
				top.pendingKey = t
				top.expectKey = false
				continue
			}
			key, path := top.pendingKey, top.path
			top.expectKey = true
			top.pendingKey = ""
			if !transcriptDiscriminatorKey(path, key) || t == "" {
				continue
			}
			if transcriptAgentKinds[t] {
				return true, decisive
			}
			if !(path == "" && key == "k" && t == "update") {
				decisive = true
			}
		default:
			if len(stack) > 0 {
				top := &stack[len(stack)-1]
				if top.object && !top.expectKey {
					top.expectKey = true
					top.pendingKey = ""
				}
			}
		}
	}
}

// transcriptDiscriminatorKey mirrors the key sets transcriptKinds reads
// at each JSON path.
func transcriptDiscriminatorKey(path, key string) bool {
	switch path {
	case "":
		return key == "k" || key == "kind" || key == "type" || key == "sessionUpdate"
	case "p", "update", "params.update":
		return key == "sessionUpdate" || key == "kind" || key == "type"
	}
	return false
}

// transcriptNeedleScanner slice-scans for quoted agent needles with a
// carry tail, so a needle split across slice boundaries still hits.
type transcriptNeedleScanner struct {
	tail []byte
}

func (s *transcriptNeedleScanner) feed(chunk []byte) bool {
	const keep = 20 // len(`"agent_message_chunk"`) - 1
	if len(s.tail) > 0 && len(chunk) > 0 {
		head := chunk
		if len(head) > keep {
			head = head[:keep]
		}
		window := make([]byte, 0, len(s.tail)+len(head))
		window = append(window, s.tail...)
		window = append(window, head...)
		for _, needle := range transcriptAgentNeedles {
			if bytes.Contains(window, needle) {
				return true
			}
		}
	}
	for _, needle := range transcriptAgentNeedles {
		if bytes.Contains(chunk, needle) {
			return true
		}
	}
	if len(chunk) >= keep {
		s.tail = append(s.tail[:0], chunk[len(chunk)-keep:]...)
	} else {
		s.tail = append(s.tail, chunk...)
		if len(s.tail) > keep {
			s.tail = append(s.tail[:0], s.tail[len(s.tail)-keep:]...)
		}
	}
	return false
}

// transcriptKinds collects the discriminator values a transcript record may
// carry, mirroring lanequeue's normalizedKind shapes.

// transcriptKinds collects the discriminator values a transcript record may
// carry, mirroring lanequeue's normalizedKind shapes.
func transcriptKinds(obj map[string]any) []string {
	var kinds []string
	add := func(m map[string]any, keys ...string) {
		for _, k := range keys {
			if s := strings.TrimSpace(stringField(m, k)); s != "" {
				kinds = append(kinds, s)
			}
		}
	}
	add(obj, "k", "kind", "type", "sessionUpdate")
	if p, ok := obj["p"].(map[string]any); ok {
		add(p, "sessionUpdate", "kind", "type")
	}
	if u, ok := obj["update"].(map[string]any); ok {
		add(u, "sessionUpdate", "kind", "type")
	}
	if params, ok := obj["params"].(map[string]any); ok {
		if u, ok := params["update"].(map[string]any); ok {
			add(u, "sessionUpdate", "kind", "type")
		}
	}
	return kinds
}

// spawnCancelledRequeueDisabled is the real-open escape hatch: setting
// BRIDGE_SPAWN_CANCELLED_REQUEUE=off|0|false keeps cancelled spawns terminal.
func spawnCancelledRequeueDisabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_SPAWN_CANCELLED_REQUEUE"))) {
	case "off", "0", "false", "no":
		return true
	default:
		return false
	}
}

// spawnCancelledMaxGeneration caps successor generations, aligned with
// the ticket MaxAttempts (lanequeue.DefaultMaxAttempts = 5).
const spawnCancelledMaxGeneration = lanequeue.DefaultMaxAttempts

// spawnCancelledBackoffMS is the per-generation requeue delay tiers:
// g1 30s, g2 60s, g3+ 180s (cap). A trailing streak >=3 raises one tier.
func spawnCancelledBackoffMS(generation, streak int) int64 {
	tiers := []int64{30_000, 60_000, 180_000}
	idx := generation - 1
	if idx < 0 {
		idx = 0
	}
	if streak >= 3 {
		idx++
	}
	if idx > len(tiers)-1 {
		idx = len(tiers) - 1
	}
	return tiers[idx]
}

// parseSpawnRequeueGeneration extracts g<n> from a
// spawn-cancelled-requeue dispatch_id; legacy ids without a suffix are
// generation 1, non-requeue ids are 0.
func parseSpawnRequeueGeneration(dispatchID string) int {
	if !strings.HasPrefix(dispatchID, "spawn-cancelled-requeue:") {
		return 0
	}
	if i := strings.LastIndex(dispatchID, ":g"); i >= 0 {
		n := 0
		for _, c := range dispatchID[i+2:] {
			if c < '0' || c > '9' {
				return 1
			}
			n = n*10 + int(c-'0')
		}
		if n > 0 {
			return n
		}
	}
	return 1
}

// trailingSpawnCancelledStreak counts the newest-first consecutive
// abandoned spawn-cancelled sessions (same trailing口径 as the spawn
// canary's ConsecutiveSpawnCancelled). A bare-cancelled session counts
// only with a bounded prompt-only transcript verdict; a session with
// agent output breaks the streak.
func (l *Ledger) trailingSpawnCancelledStreak(lanes []Lane, index map[string]string, opts ReconcileOptions) int {
	ordered := make([]Lane, 0, len(lanes))
	for _, lane := range lanes {
		if firstNonZero(lane.DispatchedAt, lane.QueuedAt, lane.CreatedAt) > 0 {
			ordered = append(ordered, lane)
		}
	}
	sort.Slice(ordered, func(i, j int) bool {
		ai := firstNonZero(ordered[i].DispatchedAt, ordered[i].QueuedAt, ordered[i].CreatedAt)
		aj := firstNonZero(ordered[j].DispatchedAt, ordered[j].QueuedAt, ordered[j].CreatedAt)
		if ai != aj {
			return ai < aj
		}
		return ordered[i].LaneID < ordered[j].LaneID
	})
	streak := 0
	for i := len(ordered) - 1; i >= 0; i-- {
		lane := ordered[i]
		if CanonicalState(lane.State) != StateAbandoned {
			break
		}
		if spawnCancellationEvidence(lane) {
			streak++
			continue
		}
		if spawnCancelledText(lane) {
			if tr := l.laneTranscriptPath(opts.TranscriptRoot, index, lane); tr != "" {
				if po, checked := transcriptPromptOnlyChecked(tr); checked && po {
					streak++
					continue
				}
			}
		}
		break
	}
	return streak
}

// requeueSpawnCancelled re-dispatches a terminal cancelled spawn with a
// generation-tagged dispatch_id (spawn-cancelled-requeue:<lane>:g<n>)
// and a NotBefore backoff, so an immediate-cancel loop cannot amplify
// at reconcile cadence. Idempotency: while the current generation's
// ticket is queued/granted/dispatched (or missing/consumed) nothing is
// enqueued; only a successor ticket that itself terminally
// cancelled/failed advances to the next generation, capped at
// MaxAttempts. Past the cap a visible evidence+event row is written
// once and requeue stops.
func (l *Ledger) requeueSpawnCancelled(ctx context.Context, lane Lane, reason string, nowMS int64, streak int) (bool, error) {
	if spawnCancelledRequeueDisabled() {
		return false, nil
	}
	if evidenceString(lane.Evidence, "spawn_cancelled_requeue_exhausted") != "" {
		return false, nil
	}
	generation := 0
	if marker := evidenceString(lane.Evidence, "spawn_cancelled_requeue"); marker != "" {
		prior := int(evidenceInt64(lane.Evidence, "spawn_cancelled_requeue_generation"))
		if prior <= 0 {
			prior = parseSpawnRequeueGeneration(marker)
		}
		var state, lastError string
		err := l.store.SQL().QueryRowContext(ctx,
			`SELECT state, COALESCE(last_error,'') FROM lane_queue WHERE dispatch_id=?`, marker).
			Scan(&state, &lastError)
		if err == sql.ErrNoRows {
			return false, nil // recorded successor consumed elsewhere; never duplicate
		}
		if err != nil {
			return false, err
		}
		switch strings.ToLower(strings.TrimSpace(state)) {
		case "cancelled", "failed", "abandoned", "dead", "expired":
			if strings.Contains(strings.ToLower(lastError), "operator") {
				return false, nil
			}
			generation = prior + 1
		default:
			return false, nil
		}
	} else if g := parseSpawnRequeueGeneration(lane.DispatchID); g > 0 {
		// This session is itself a requeue successor: continue its chain.
		generation = g + 1
	} else if g := evidenceInt64(lane.Evidence, "spawn_cancelled_attempt_generation"); g > 0 {
		generation = int(g) + 1
	} else {
		generation = 1
	}
	if generation > spawnCancelledMaxGeneration {
		visible := fmt.Sprintf("generation %d exceeds max_attempts %d; spawn-cancelled requeue stopped",
			generation, spawnCancelledMaxGeneration)
		if _, err := l.touchLane(ctx, lane.LaneID, func(x *Lane) error {
			x.Evidence = mergeMap(x.Evidence, map[string]any{
				"spawn_cancelled_requeue_exhausted":       visible,
				"spawn_cancelled_requeue_exhausted_at_ms": nowMS,
				"spawn_cancelled_streak":                  streak,
			})
			return nil
		}); err != nil {
			return false, err
		}
		if _, err := l.AppendLaneEvent(ctx, LaneEvent{
			LaneID: lane.LaneID, Kind: "spawn_cancelled_requeue_exhausted",
			FromState: lane.State, ToState: lane.State, Source: "reconciler",
			ExternalID: lane.ExternalID, Reason: visible,
			Payload: map[string]any{
				"class": "spawn_no_ext", "generation": generation,
				"max_attempts": spawnCancelledMaxGeneration, "streak": streak,
			},
			CreatedAt: nowMS,
		}); err != nil {
			return false, err
		}
		return false, nil
	}
	backoffMS := spawnCancelledBackoffMS(generation, streak)
	notBeforeMS := nowMS + backoffMS
	dispatchID := fmt.Sprintf("spawn-cancelled-requeue:%s:g%d", lane.LaneID, generation)
	promptRef := l.lanePromptRef(ctx, lane)
	payload, _ := json.Marshal(map[string]any{
		"reason": "spawn_cancelled", "class": "spawn_no_ext", "detail": reason,
		"lane_id": lane.LaneID, "prompt_ref": promptRef,
		"generation": generation, "streak": streak,
		"backoff_ms": backoffMS, "not_before_ms": notBeforeMS,
		"error_code": spawnCancellationSummary(lane),
	})
	ticket, dedup, err := l.store.EnqueueLane(ctx, bridgedb.LaneEnqueueInput{
		DispatchID: dispatchID, LaneID: lane.LaneID, AgentType: "lane",
		WorkingDir: lane.Folder, PromptRef: promptRef,
		PayloadJSON: string(payload), MaxAttempts: spawnCancelledMaxGeneration,
		NotBeforeMS: notBeforeMS,
	})
	if err != nil {
		return false, err
	}
	if _, err := l.touchLane(ctx, lane.LaneID, func(x *Lane) error {
		x.Evidence = mergeMap(x.Evidence, map[string]any{
			"spawn_cancelled_requeue": dispatchID, "spawn_cancelled_requeue_ticket_id": ticket.TicketID,
			"spawn_cancelled_requeue_at_ms":      nowMS,
			"spawn_cancelled_requeue_generation": generation,
			"spawn_cancelled_streak":             streak,
			"spawn_cancelled_backoff_ms":         backoffMS,
			"spawn_cancelled_not_before_ms":      notBeforeMS,
		})
		return nil
	}); err != nil {
		return false, err
	}
	if _, err := l.AppendLaneEvent(ctx, LaneEvent{
		LaneID: lane.LaneID, Kind: "requeue", FromState: lane.State, ToState: lane.State,
		Source: "reconciler", ExternalID: lane.ExternalID,
		Reason: "spawn cancelled before agent output -> requeued",
		Payload: map[string]any{
			"class": "spawn_no_ext", "dispatch_id": dispatchID, "ticket_id": ticket.TicketID,
			"dedup": dedup, "requeued_at_ms": nowMS, "generation": generation,
			"streak": streak, "backoff_ms": backoffMS, "not_before_ms": notBeforeMS,
		},
		CreatedAt: nowMS,
	}); err != nil {
		return false, err
	}
	if streak >= 3 {
		// Consecutive-cancelled disposition: backoff raised one tier,
		// recorded as its own visible event row.
		if _, err := l.AppendLaneEvent(ctx, LaneEvent{
			LaneID: lane.LaneID, Kind: "spawn_cancelled_streak",
			FromState: lane.State, ToState: lane.State, Source: "reconciler",
			ExternalID: lane.ExternalID,
			Reason:     fmt.Sprintf("trailing spawn-cancelled streak %d >=3; requeue backoff raised one tier to %dms", streak, backoffMS),
			Payload: map[string]any{
				"class": "spawn_no_ext", "dispatch_id": dispatchID,
				"generation": generation, "streak": streak,
				"backoff_ms": backoffMS, "not_before_ms": notBeforeMS,
			},
			CreatedAt: nowMS,
		}); err != nil {
			return false, err
		}
	}
	return !dedup, nil
}

const parkedClassification = "pool-collapse-parked"

// parkedSuccessorDispatchID 与 acp-remote migrate_parked.go 同算法:
// parked-requeue:<原dispatch_id>, 无则 parked-requeue:<lane>:<external>;
// 超 128B sha256 截断 (prefix+hex(sum[:24]))。两处必须恒等, 双向对账靠它。
func parkedSuccessorDispatchID(origDispatchID, laneID, externalID string) string {
	var id string
	if orig := strings.TrimSpace(origDispatchID); orig != "" {
		id = "parked-requeue:" + orig
	} else {
		id = "parked-requeue:" + strings.TrimSpace(laneID) + ":" + strings.TrimSpace(externalID)
	}
	if len(id) <= 128 {
		return id
	}
	sum := sha256.Sum256([]byte(id))
	return "parked-requeue:" + hex.EncodeToString(sum[:24])
}

// parkedSuccessorIDFor 优先用 PARKED payload 预计算的 id (合法长度内),
// 缺失/超长时按同算法从 lane 身份重算, 保证确定性。
func parkedSuccessorIDFor(lane Lane, p inboxPayload) string {
	if id := strings.TrimSpace(p.SuccessorDispatchID); id != "" && len(id) <= 128 {
		return id
	}
	orig := strings.TrimSpace(p.DispatchID)
	if orig == "" {
		orig = lane.DispatchID
	}
	ext := strings.TrimSpace(p.ExternalID)
	if ext == "" {
		ext = lane.ExternalID
	}
	return parkedSuccessorDispatchID(orig, lane.LaneID, ext)
}

// requeueParked 消费 PARKED 记录入队 successor, 仿 requeueSpawnCancelled:
// 确定性 dispatch_id + lane_queue 唯一约束保证恰 1 (幂等不靠内存标记,
// 重启重放/重复 tick 都安全)。prompt_ref 三源 (lanePromptRef) 皆空时
// 不入队, evidence parked_successor_status=skipped_no_prompt_ref +
// skip_reason 可见, 并写带 dispatch_id 的结构化日志与 lane 事件 (状态
// 变化时才写, 不刷屏)。lane 已终局 (operator cancel 等) 不复活。
// NotBefore 退避值 UNKNOWN, 不 invent: 不设 (0), successor 立即可派。
func (l *Ledger) requeueParked(ctx context.Context, lane Lane, nowMS int64) (bool, error) {
	if !evidenceBool(lane.Evidence, "parked_successor_requested") {
		return false, nil
	}
	dispatchID := evidenceString(lane.Evidence, "parked_successor_dispatch_id")
	if dispatchID == "" || len(dispatchID) > 128 {
		orig := evidenceString(lane.Evidence, "parked_dispatch_id")
		if orig == "" {
			orig = lane.DispatchID
		}
		dispatchID = parkedSuccessorDispatchID(orig, lane.LaneID, lane.ExternalID)
	}
	prevStatus := evidenceString(lane.Evidence, "parked_successor_status")

	// 已入队且票还在: 短路 (票被删/未入的中间态则继续补入)。
	if prevStatus == "enqueued" {
		var n int
		if err := l.store.SQL().QueryRowContext(ctx,
			`SELECT count(*) FROM lane_queue WHERE dispatch_id=?`, dispatchID).Scan(&n); err == nil && n > 0 {
			return false, nil
		}
	}

	skip := func(status, reason string) (bool, error) {
		if prevStatus == status &&
			evidenceString(lane.Evidence, "parked_successor_dispatch_id") == dispatchID {
			return false, nil // 已记录过, 不重复写日志/事件
		}
		if _, err := l.touchLane(ctx, lane.LaneID, func(x *Lane) error {
			x.Evidence = mergeMap(x.Evidence, map[string]any{
				"parked_successor_status":      status,
				"parked_successor_skip_reason": reason,
				"parked_successor_dispatch_id": dispatchID,
				"parked_successor_checked_ms":  nowMS,
			})
			return nil
		}); err != nil {
			return false, err
		}
		log.Printf("PARKED-SUCCESSOR-SKIPPED lane_id=%s external_id=%s dispatch_id=%s status=%s reason=%s",
			lane.LaneID, lane.ExternalID, dispatchID, status, reason)
		_, err := l.AppendLaneEvent(ctx, LaneEvent{
			LaneID: lane.LaneID, Kind: "parked_successor_skipped",
			FromState: lane.State, ToState: lane.State, Source: "reconciler",
			ExternalID: lane.ExternalID,
			Reason:     "parked successor skipped: " + reason,
			Payload: map[string]any{
				"class": "parked", "dispatch_id": dispatchID,
				"status": status, "skip_reason": reason,
			},
			CreatedAt: nowMS,
		})
		return false, err
	}

	promptRef := l.lanePromptRef(ctx, lane)
	if promptRef == "" {
		return skip("skipped_no_prompt_ref",
			"prompt_ref empty from metadata/evidence/lane_queue; acp-remote prompt_ref_status="+
				firstNonEmpty(evidenceString(lane.Evidence, "parked_prompt_ref_status"), "unknown"))
	}
	if isTerminalLaneState(lane.State) {
		return skip("skipped_terminal",
			"lane state "+CanonicalState(lane.State)+" is terminal (operator cancel/settled); not resurrecting")
	}

	ev := lane.Evidence
	payload, _ := json.Marshal(map[string]any{
		"reason": "pool_collapse_parked", "class": "parked",
		"lane_id": lane.LaneID, "external_id": lane.ExternalID,
		"trace":                 evidenceString(ev, "parked_trace"),
		"error_code":            evidenceString(ev, "parked_error_code"),
		"checkpoint_ref":        evidenceString(ev, "parked_checkpoint_ref"),
		"checkpoint_commit":     evidenceString(ev, "parked_checkpoint_commit"),
		"checkpoint_status":     evidenceString(ev, "parked_checkpoint_status"),
		"snapshot_path":         evidenceString(ev, "parked_snapshot_path"),
		"prompt_ref":            promptRef,
		"prompt_ref_status":     evidenceString(ev, "parked_prompt_ref_status"),
		"parked_at_ms":          evidenceInt64(ev, "parked_since_ms"),
		"parked_since_ms":       evidenceInt64(ev, "parked_since_ms"),
		"suspend_deadline_ms":   evidenceInt64(ev, "parked_suspend_deadline_ms"),
		"dispatch_id":           evidenceString(ev, "parked_dispatch_id"),
		"successor_dispatch_id": dispatchID,
	})
	ticket, dedup, err := l.store.EnqueueLane(ctx, bridgedb.LaneEnqueueInput{
		DispatchID: dispatchID, LaneID: lane.LaneID, AgentType: "lane",
		WorkingDir: lane.Folder, PromptRef: promptRef,
		PayloadJSON: string(payload), MaxAttempts: 5,
		// NotBeforeMS 不设: 退避值 UNKNOWN, 不 invent。
	})
	if err != nil {
		return false, err
	}
	if _, err := l.touchLane(ctx, lane.LaneID, func(x *Lane) error {
		x.Evidence = mergeMap(x.Evidence, map[string]any{
			"parked_successor_status":      "enqueued",
			"parked_successor_ticket_id":   ticket.TicketID,
			"parked_successor_dispatch_id": dispatchID,
			"parked_successor_skip_reason": "",
			"parked_successor_at_ms":       nowMS,
		})
		return nil
	}); err != nil {
		return false, err
	}
	if prevStatus != "enqueued" {
		log.Printf("PARKED-SUCCESSOR-ENQUEUED lane_id=%s external_id=%s dispatch_id=%s ticket_id=%s dedup=%v",
			lane.LaneID, lane.ExternalID, dispatchID, ticket.TicketID, dedup)
		if _, err := l.AppendLaneEvent(ctx, LaneEvent{
			LaneID: lane.LaneID, Kind: "parked_successor",
			FromState: lane.State, ToState: lane.State, Source: "reconciler",
			ExternalID: lane.ExternalID,
			Reason:     "pool-collapse parked -> successor enqueued",
			Payload: map[string]any{
				"class": "parked", "dispatch_id": dispatchID,
				"ticket_id": ticket.TicketID, "dedup": dedup,
				"prompt_ref": promptRef, "enqueued_at_ms": nowMS,
			},
			CreatedAt: nowMS,
		}); err != nil {
			return false, err
		}
	}
	return !dedup, nil
}

func isTerminalLaneState(s string) bool {
	switch CanonicalState(s) {
	case StateSettled, StateMerged, StateDeployed, StateAbandoned:
		return true
	}
	return false
}

func isDeliveredState(s string) bool {
	switch CanonicalState(s) {
	case StateMerged, StateDeployed:
		return true
	}
	return false
}

func deriveCountsFromRows(rows []ReconcileRow) map[string]int {
	c := map[string]int{"total": len(rows)}
	for _, r := range rows {
		c["class."+r.Class]++
		c["state."+CanonicalState(r.State)]++
		switch r.Class {
		case "live":
			c["running_live"]++
			c["candidate_strict_growth"]++
		case "stall_zombie", "stalled", "zombie", "silent_length", "repetition":
			c["abnormal"]++
			c["stopped"]++
		case "spawn_no_ext", "no_external":
			c["abnormal"]++
			c["no_external"]++
		case "lease_migration_terminal", "gateway_504_429", "oversize":
			c["abnormal"]++
		case "merge_overdue":
			c["overdue"]++
		case "merge_overdue_p0":
			c["overdue"]++
			c["overdue_p0"]++
		}
	}
	return c
}

func laneMetadataString(l Lane, keys ...string) string {
	for _, k := range keys {
		if v, ok := l.Metadata[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return s
			}
		}
	}
	return ""
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func firstNonZero(vals ...int64) int64 {
	for _, v := range vals {
		if v > 0 {
			return v
		}
	}
	return 0
}

func durationMS(start, end int64) int64 {
	if start <= 0 || end <= start {
		return 0
	}
	return end - start
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// WatchReconcile runs ReconcileLanes every interval until ctx is cancelled. The
// interval is a parameter, not a hardcoded 60s.
func (l *Ledger) WatchReconcile(ctx context.Context, interval time.Duration, opts ReconcileOptions) <-chan LaneReconcileResult {
	if interval <= 0 {
		interval = DefaultReconcileInterval
	}
	out := make(chan LaneReconcileResult, 1)
	go func() {
		defer close(out)
		t := time.NewTicker(interval)
		defer t.Stop()
		for {
			opts.Now = time.Now()
			r, _ := l.ReconcileLanes(ctx, opts)
			select {
			case out <- r:
			case <-ctx.Done():
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()
	return out
}

// --- low-frequency git head cache -----------------------------------------

type gitCacheEntry struct {
	Head        string `json:"head"`
	CheckedAtMS int64  `json:"checked_at_ms"`
}

type gitHeadCache struct {
	path    string
	ttl     time.Duration
	entries map[string]gitCacheEntry
	dirty   bool
}

func defaultGitCachePath() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".local", "state", "bridge", "lane-git-cache.json")
}

func loadGitHeadCache(path string, ttl time.Duration) *gitHeadCache {
	c := &gitHeadCache{path: path, ttl: ttl, entries: map[string]gitCacheEntry{}}
	if path == "" {
		return c
	}
	if b, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(b, &c.entries)
	}
	return c
}

// head returns the remote branch head, using the cache while it is younger
// than the TTL. fresh reports whether the value came from the cache.
func (c *gitHeadCache) head(ctx context.Context, repo, branch string, timeout time.Duration) (string, int64, bool, error) {
	key := repo + "|" + branch
	now := time.Now()
	if e, ok := c.entries[key]; ok && e.Head != "" && now.Sub(time.UnixMilli(e.CheckedAtMS)) < c.ttl {
		return e.Head, e.CheckedAtMS, true, nil
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "ls-remote", "--heads", repo, "refs/heads/"+branch)
	out, err := cmd.Output()
	if err != nil {
		return "", 0, false, err
	}
	fields := strings.Fields(string(out))
	if len(fields) < 2 {
		return "", 0, false, fmt.Errorf("branch %q not found on remote", branch)
	}
	e := gitCacheEntry{Head: fields[0], CheckedAtMS: now.UnixMilli()}
	c.entries[key] = e
	c.dirty = true
	c.save()
	return e.Head, e.CheckedAtMS, false, nil
}

func (c *gitHeadCache) save() {
	if c.path == "" || !c.dirty {
		return
	}
	b, err := json.MarshalIndent(c.entries, "", "  ")
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(c.path), 0o755); err == nil {
		_ = os.WriteFile(c.path, b, 0o600)
	}
	c.dirty = false
}
