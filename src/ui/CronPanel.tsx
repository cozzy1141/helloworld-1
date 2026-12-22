/**
 * Cron panel (Wave 2 P10).
 *
 * HONESTY CONTRACT — page closed = no run:
 *   This panel is the visible boundary of the scheduler. It says, in the header
 *   and on every row, that runs happen only while this tab is open. Nothing
 *   executes outside this tab: closing the tab stops the 60s ticker immediately
 *   and reopening performs at most one catch-up per plan.
 */

import { useEffect, useState, useSyncExternalStore } from "react";

import {
  describeSchedule,
  type CreateScheduleInput,
  type CronSchedule,
  type CronStore,
  type ScheduleView,
} from "../cron/schedules.ts";
import type { CronTicker } from "../cron/wake.ts";

export interface CronPanelProps {
  store: CronStore;
  /** In-tab ticker; started on mount and stopped on unmount (tab close). */
  ticker?: CronTicker;
  /** Injected for deterministic renders/tests. */
  now?: number;
  onDelete?: (id: string) => void | Promise<void>;
  onCreate?: (input: CreateScheduleInput) => void | Promise<void>;
  title?: string;
}

const STATUS_COLOR: Record<ScheduleView["status"], string> = {
  scheduled: "var(--oa-accent,#4f6f6a)",
  ran: "var(--oa-success,#476b4f)",
  "missed (tab closed)": "var(--oa-warning,#73613a)",
  "catch-up running": "var(--oa-accent,#4f6f6a)",
};

export function CronPanel(props: CronPanelProps): React.JSX.Element {
  const { store, ticker, now = Date.now(), onDelete, onCreate, title = "定时任务" } = props;
  const schedules = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const [cron, setCron] = useState("*/15 * * * *");
  const [brief, setBrief] = useState("");
  const [titleInput, setTitleInput] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);

  useEffect(() => {
    ticker?.start();
    return () => ticker?.stop();
  }, [ticker]);

  const views = schedules.map((schedule) => describeSchedule(schedule, now));

  return (
    <section
      aria-label={title}
      style={{ font: "13px/1.45 ui-sans-serif, system-ui, sans-serif", color: "var(--oa-text,#1a1a1a)", padding: 12 }}
    >
      <header style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12 }}>
        <h2 style={{ margin: 0, fontSize: 15 }}>{title}</h2>
        <span style={{ color: "var(--oa-text-secondary,#3d3d3d)" }}>{views.length} 个计划 · 仅本标签页</span>
      </header>

      <div
        role="status"
        style={{
          marginTop: 8,
          padding: "6px 10px",
          border: "1px solid var(--oa-warning-border,#c9bda0)",
          background: "var(--oa-warning-bg,#f1efe8)",
          color: "var(--oa-warning,#73613a)",
          borderRadius: 6,
        }}
      >
        关闭标签页即停止 · 最多补跑一次。
      </div>

      {onCreate ? (
        <form
          data-testid="cron-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!brief.trim()) return;
            setCreateError(null);
            void (async () => {
              try {
                await onCreate({
                  cron,
                  brief,
                  ...(titleInput.trim() ? { title: titleInput.trim() } : {}),
                });
                setBrief("");
                setTitleInput("");
              } catch (error) {
                setCreateError(error instanceof Error ? error.message : String(error));
              }
            })();
          }}
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(140px, 1fr) minmax(120px, 1fr) minmax(180px, 2fr) auto",
            gap: 6,
            marginBottom: 12,
          }}
        >
          <input
            aria-label="cron expression"
            value={cron}
            onChange={(event) => setCron(event.target.value)}
            placeholder="*/15 * * * *"
            style={{ fontFamily: "ui-monospace, monospace", padding: "4px 6px" }}
          />
          <input
            aria-label="schedule title"
            value={titleInput}
            onChange={(event) => setTitleInput(event.target.value)}
            placeholder="名称（可选）"
            style={{ padding: "4px 6px" }}
          />
          <input
            aria-label="task brief"
            value={brief}
            onChange={(event) => setBrief(event.target.value)}
            placeholder="每次运行发给任务的指令"
            style={{ padding: "4px 6px" }}
          />
          <button type="submit">添加</button>
        </form>
      ) : null}

      {createError ? (
        <p
          role="alert"
          data-testid="cron-create-error"
          style={{
            margin: "0 0 10px",
            padding: "6px 10px",
            border: "1px solid var(--oa-danger-border,#d8a3a3)",
            background: "var(--oa-danger-bg,#f8eaea)",
            color: "var(--oa-danger,#8a2f2f)",
            borderRadius: 6,
          }}
        >
          {createError}
        </p>
      ) : null}

      {views.length === 0 ? (
        <p style={{ color: "var(--oa-text-muted,#5c5c5c)" }}>暂无定时任务。</p>
      ) : (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {views.map((view) => (
            <CronRow key={view.schedule.id} view={view} onDelete={onDelete} />
          ))}
        </ul>
      )}
    </section>
  );
}

function CronRow({
  view,
  onDelete,
}: {
  view: ScheduleView;
  onDelete?: (id: string) => void | Promise<void>;
}) {
  const schedule: CronSchedule = view.schedule;
  return (
    <li
      style={{
        border: "1px solid var(--oa-border,#d9d9d9)",
        borderRadius: 8,
        padding: "8px 10px",
        margin: "0 0 8px",
        background: schedule.enabled ? "var(--oa-surface,#ffffff)" : "var(--oa-surface-2,#ececec)",
      }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <strong>{schedule.title}</strong>
        <code style={{ fontSize: 11, color: "var(--oa-text-secondary,#3d3d3d)" }}>{schedule.cron} (UTC)</code>
        <span
          style={{
            color: STATUS_COLOR[view.status],
            border: `1px solid ${STATUS_COLOR[view.status]}`,
            borderRadius: 4,
            padding: "0 5px",
            fontSize: 11,
          }}
        >
          {view.status}
        </span>
        {view.missedText ? (
          <span
            style={{
              color: "var(--oa-warning,#73613a)",
              border: "1px solid var(--oa-warning-border,#c9bda0)",
              background: "var(--oa-warning-bg,#f1efe8)",
              borderRadius: 4,
              padding: "0 5px",
              fontSize: 11,
            }}
          >
            missed (tab closed)
          </span>
        ) : null}
        {view.missedText ? <span style={{ color: "var(--oa-warning,#73613a)", fontSize: 11 }}>{view.missedText}</span> : null}
        {!schedule.enabled ? <span style={{ color: "var(--oa-text-muted,#5c5c5c)", fontSize: 11 }}>disabled</span> : null}
      </div>

      <div style={{ color: "var(--oa-text-secondary,#3d3d3d)", marginTop: 4, whiteSpace: "pre-wrap" }}>{schedule.brief}</div>

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 4, fontSize: 11 }}>
        <span style={{ color: "var(--oa-text-secondary,#3d3d3d)" }}>
          {view.nextRunLabel} · {view.nextRunAt ? new Date(view.nextRunAt).toISOString() : "—"}
        </span>
        <span style={{ color: "var(--oa-warning,#73613a)" }}>{view.honestyLabel}</span>
        {schedule.lastRunAt ? (
          <span style={{ color: "var(--oa-text-muted,#5c5c5c)" }}>last run {new Date(schedule.lastRunAt).toISOString()}</span>
        ) : null}
        {schedule.lastTaskId ? (
          <span style={{ color: "var(--oa-text-muted,#5c5c5c)", fontFamily: "ui-monospace, monospace" }}>task {schedule.lastTaskId}</span>
        ) : null}
        {onDelete ? (
          <button
            type="button"
            onClick={() => {
              void Promise.resolve(onDelete(schedule.id));
            }}
            style={{ fontSize: 11 }}
          >
            Delete
          </button>
        ) : null}
      </div>
    </li>
  );
}

export default CronPanel;