package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/taskshadow"
)

// shadowOutput is the machine-readable result of one `tasks db shadow`
// action.  It deliberately omits full observation rows and claim secrets.
type shadowOutput struct {
	Action               string                      `json:"action"`
	Shadow               string                      `json:"shadow"`
	Owner                string                      `json:"owner"`
	AttemptsSource       string                      `json:"attempts_source"`
	AuthorityTasks       int                         `json:"authority_tasks"`
	AuthorityDigest      string                      `json:"authority_digest_before"`
	AuthorityDigestAfter string                      `json:"authority_digest_after"`
	AuthorityUnchanged   bool                        `json:"authority_unchanged"`
	Plan                 *taskshadow.PlanMeta        `json:"plan,omitempty"`
	Written              int                         `json:"written"`
	Reconcile            *taskshadow.ReconcileResult `json:"reconcile,omitempty"`
	Diff                 taskshadow.Report           `json:"diff"`
	Exit                 taskshadow.ExitDecision     `json:"exit"`
	ReceiptID            int64                       `json:"receipt_id,omitempty"`
	Purged               bool                        `json:"purged,omitempty"`
}

func parseShadowTime(raw string, def time.Time) (time.Time, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return def, nil
	}
	t, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		return time.Time{}, fmt.Errorf("bad time %q (want RFC3339): %w", raw, err)
	}
	return t.UTC(), nil
}

// runTaskShadow is the S1 shadow surface: an append-only observation ledger in
// an isolated temp DB, diffed against the real authority.  It never writes the
// authority and it declares its own cutover/delete lifetime (<=24h).
func runTaskShadow(rest []string, f taskDBFlags) {
	ctx := context.Background()
	action := "run"
	if len(rest) > 0 {
		action = rest[0]
	}
	switch action {
	case "run", "read", "reconcile", "exit", "purge":
	default:
		taskExit(fmt.Errorf("未知 shadow 动作 %q（支持 run|read|reconcile|exit|purge）", action))
	}
	if strings.TrimSpace(f.shadow) == "" {
		taskExit(fmt.Errorf("shadow 需要 -shadow PATH（会话临时目录下的独立账本 DB）"))
	}
	if action == "purge" {
		abs, err := taskshadow.ResolveShadowPath(f.shadow)
		if err != nil {
			taskExit(err)
		}
		if _, err := os.Stat(abs); errors.Is(err, os.ErrNotExist) {
			out := shadowOutput{Action: action, Shadow: abs}
			if f.jsonOut {
				writeJSON(os.Stdout, out)
			} else {
				fmt.Fprintf(os.Stdout, "shadow purge path=%s due=false (absent)\n", abs)
			}
			return
		}
	}
	l, err := taskshadow.OpenLedger(f.shadow)
	if err != nil {
		taskExit(err)
	}
	defer l.Close()

	now := time.Now().UTC()
	if action == "purge" {
		due, err := l.PurgeDue(ctx, now)
		if err != nil {
			taskExit(err)
		}
		out := shadowOutput{Action: action, Shadow: l.Path(), Purged: due}
		if f.jsonOut {
			writeJSON(os.Stdout, out)
		} else {
			fmt.Fprintf(os.Stdout, "shadow purge path=%s due=%t\n", out.Shadow, due)
		}
		return
	}

	// The authority is opened read-only: shadow never migrates or writes it.
	st, err := bridgedb.Open(ctx, bridgedb.Options{
		Path: strings.TrimSpace(f.db), Role: "bridge-tasks-shadow", NoRegister: true, ReadOnly: true,
	})
	if err != nil {
		taskExit(err)
	}
	defer st.Close()
	cutover, err := parseShadowTime(f.cutoverAt, now.Add(time.Hour))
	if err != nil {
		taskExit(err)
	}
	deleteAt, err := parseShadowTime(f.deleteAt, now.Add(2*time.Hour))
	if err != nil {
		taskExit(err)
	}
	// An existing plan is the single truth for this shadow; flags may only
	// restate it (InitPlan rejects any change).
	owner := taskOwner(f)
	if plan, ok, err := l.Plan(ctx); err != nil {
		taskExit(err)
	} else if ok {
		if strings.TrimSpace(f.cutoverAt) == "" {
			cutover = time.UnixMilli(plan.CutoverAt).UTC()
		}
		if strings.TrimSpace(f.deleteAt) == "" {
			deleteAt = time.UnixMilli(plan.DeleteAt).UTC()
		}
		if strings.TrimSpace(f.owner) == "" {
			owner = plan.Owner
		}
	}
	auth, err := taskshadow.ReadAuthority(ctx, st.SQL())
	if err != nil {
		taskExit(err)
	}
	out := shadowOutput{
		Action: action, Shadow: l.Path(), Owner: owner,
		AttemptsSource: auth.AttemptsSource, AuthorityTasks: len(auth.Records),
		AuthorityDigest: auth.Digest,
	}

	if action == "run" {
		plan, err := l.InitPlan(ctx, owner, cutover, deleteAt, now)
		if err != nil {
			taskExit(err)
		}
		out.Plan = &plan
		cutover = time.UnixMilli(plan.CutoverAt).UTC()
		deleteAt = time.UnixMilli(plan.DeleteAt).UTC()
		w, err := l.WriteObservations(ctx, auth.Records, taskshadow.WriteOptions{
			Writer: "shadow-writer", Source: "authority_projection", At: now,
		})
		if err != nil {
			taskExit(err)
		}
		out.Written = w.Written
	}
	if action == "reconcile" || (action == "run" && f.reconcile) {
		rec, err := l.Reconcile(ctx, auth.Records, taskshadow.ReconcileOptions{
			WriteOptions:   taskshadow.WriteOptions{Writer: "shadow-reconciler", Source: "reconcile", At: now},
			RetractOrphans: f.retractOrphans,
			Reason:         "orphan_observation",
		})
		if err != nil {
			taskExit(err)
		}
		out.Reconcile = &rec
	}

	obs, err := l.LatestObservations(ctx)
	if err != nil {
		taskExit(err)
	}
	out.Diff = taskshadow.Diff(auth.Records, obs)
	out.Exit = taskshadow.EvaluateExit(out.Diff, taskshadow.ExitOptions{
		Now: now, CutoverAt: cutover, DeleteAt: deleteAt, Owner: owner,
	})
	if action == "run" || action == "exit" {
		id, err := l.RecordReceipt(ctx, out.Diff, out.Exit, auth.Digest)
		if err != nil {
			taskExit(err)
		}
		out.ReceiptID = id
	}
	after, err := taskshadow.ReadAuthority(ctx, st.SQL())
	if err != nil {
		taskExit(err)
	}
	out.AuthorityDigestAfter = after.Digest
	out.AuthorityUnchanged = after.Digest == auth.Digest
	if !out.AuthorityUnchanged {
		taskExit(fmt.Errorf("authority digest changed during shadow (%s -> %s): dual write", auth.Digest, after.Digest))
	}

	if f.jsonOut {
		writeJSON(os.Stdout, out)
	} else {
		writeShadowText(out)
	}
	if !out.Exit.CanExit {
		os.Exit(1)
	}
}

func writeShadowText(out shadowOutput) {
	fmt.Fprintf(os.Stdout, "shadow action=%s path=%s owner=%s attempts_source=%s authority_tasks=%d\n",
		out.Action, out.Shadow, out.Owner, out.AttemptsSource, out.AuthorityTasks)
	if out.Plan != nil {
		fmt.Fprintf(os.Stdout, "shadow plan: created_at=%s cutover_at=%s delete_at=%s (<=24h)\n",
			time.UnixMilli(out.Plan.CreatedAt).UTC().Format(time.RFC3339),
			time.UnixMilli(out.Plan.CutoverAt).UTC().Format(time.RFC3339),
			time.UnixMilli(out.Plan.DeleteAt).UTC().Format(time.RFC3339))
	}
	if out.Written > 0 {
		fmt.Fprintf(os.Stdout, "shadow writer: written=%d\n", out.Written)
	}
	if out.Reconcile != nil {
		r := out.Reconcile
		fmt.Fprintf(os.Stdout, "shadow reconcile: missing=%d repaired=%d stale=%d unchanged=%d written=%d orphans=%d retracted=%d\n",
			r.Missing, r.Repaired, r.Stale, r.Unchanged, r.Written, len(r.Orphans), r.Retractions)
	}
	fmt.Fprint(os.Stdout, taskshadow.FormatText(out.Diff))
	fmt.Fprintf(os.Stdout, "shadow exit: can_exit=%t reason=%q cutover_at=%s delete_at=%s\n",
		out.Exit.CanExit, out.Exit.Reason,
		time.UnixMilli(out.Exit.CutoverAt).UTC().Format(time.RFC3339),
		time.UnixMilli(out.Exit.DeleteAt).UTC().Format(time.RFC3339))
	if out.ReceiptID > 0 {
		fmt.Fprintf(os.Stdout, "shadow receipt: id=%d\n", out.ReceiptID)
	}
	fmt.Fprintf(os.Stdout, "shadow authority: unchanged=%t digest=%s\n", out.AuthorityUnchanged, out.AuthorityDigestAfter)
}
