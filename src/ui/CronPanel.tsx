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
  scheduled: "#2563eb",
  ran: "#15803d",
  "missed (tab closed)": "#b45309",
  "catch-up running": "#7c3aed",
};

export function CronPanel(props: CronPanelProps): React.JSX.Element {
  const { store, ticker, now = Date.now(), onDelete, onCreate, title = "Cron schedules" } = props;
  const schedules = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const [cron, setCron] = useState("*/15 * * * *");
  const [brief, setBrief] = useState("");
  const [titleInput, setTitleInput] = useState("");

  useEffect(() => {
    ticker?.start();
    return () => ticker?.stop();
  }, [ticker]);

  const views = schedules.map((schedule) => describeSchedule(schedule, now));

  return (
    <section
      aria-label={title}
      style={{ font: "13px/1.45 ui-sans-serif, system-ui, sans-serif", color: "#111827", padding: 12 }}
    >
      <header style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12 }}>
        <h2 style={{ margin: 0, fontSize: 15 }}>{title}</h2>
        <span style={{ color: "#4b5563" }}>{views.length} plan(s) · tab-only scheduler</span>
      </header>

      <div
        role="status"
        style={{
          marginTop: 8,
          padding: "6px 10px",
          border: "1px solid #f59e0b",
          background: "#fffbeb",
          color: "#92400e",
          borderRadius: 6,
        }}
      >
        页关了不运行：执行只发生在当前标签页打开时。重新打开时每个计划最多补跑一次，其余到期轮次记为 missed
        (tab closed)，不会重放。
      </div>

      <p style={{ margin: "6px 0 10px", color: "#4b5563" }}>
        仅当前标签页：60 秒轮询只在本页存活期间工作；没有 Worker 触发器，也没有跨页面的补跑。
      </p>

      {onCreate ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!brief.trim()) return;
            void Promise.resolve(
              onCreate({
                cron,
                brief,
                ...(titleInput.trim() ? { title: titleInput.trim() } : {}),
              }),
            ).then(() => {
              setBrief("");
              setTitleInput("");
            });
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
            placeholder="title (optional)"
            style={{ padding: "4px 6px" }}
          />
          <input
            aria-label="task brief"
            value={brief}
            onChange={(event) => setBrief(event.target.value)}
            placeholder="brief handed to the agent on each run"
            style={{ padding: "4px 6px" }}
          />
          <button type="submit">Add plan</button>
        </form>
      ) : null}

      {views.length === 0 ? (
        <p style={{ color: "#6b7280" }}>No cron plans yet.</p>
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
        border: "1px solid #e5e7eb",
        borderRadius: 8,
        padding: "8px 10px",
        margin: "0 0 8px",
        background: schedule.enabled ? "#fff" : "#f9fafb",
      }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <strong>{schedule.title}</strong>
        <code style={{ fontSize: 11, color: "#374151" }}>{schedule.cron} (UTC)</code>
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
              color: "#b45309",
              border: "1px solid #fcd34d",
              background: "#fffbeb",
              borderRadius: 4,
              padding: "0 5px",
              fontSize: 11,
            }}
          >
            missed (tab closed)
          </span>
        ) : null}
        {view.missedText ? <span style={{ color: "#b45309", fontSize: 11 }}>{view.missedText}</span> : null}
        {!schedule.enabled ? <span style={{ color: "#6b7280", fontSize: 11 }}>disabled</span> : null}
      </div>

      <div style={{ color: "#374151", marginTop: 4, whiteSpace: "pre-wrap" }}>{schedule.brief}</div>

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 4, fontSize: 11 }}>
        <span style={{ color: "#4b5563" }}>
          {view.nextRunLabel} · {view.nextRunAt ? new Date(view.nextRunAt).toISOString() : "—"}
        </span>
        <span style={{ color: "#92400e" }}>{view.honestyLabel}</span>
        {schedule.lastRunAt ? (
          <span style={{ color: "#6b7280" }}>last run {new Date(schedule.lastRunAt).toISOString()}</span>
        ) : null}
        {schedule.lastTaskId ? (
          <span style={{ color: "#6b7280", fontFamily: "ui-monospace, monospace" }}>task {schedule.lastTaskId}</span>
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