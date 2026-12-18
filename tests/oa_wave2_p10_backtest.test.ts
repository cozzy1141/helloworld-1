/**
 * OA Wave 2 P10 backtest — honest cron subset.
 *
 * Layers covered:
 *   1. logic: parser, store persistence, wake() catch-up/missed, in-tab ticker
 *      with an injected clock and injected interval;
 *   2. D1: the Worker handler writes scheduled/ran/missed/catch-up rows to a
 *      fake D1 binding and never executes anything;
 *   3. copy: no file claims background/page-closed execution.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AgentQueues } from "../src/agent/queues.ts";
import { CronPanel } from "../src/ui/CronPanel.tsx";
import {
  CronExpressionError,
  CronValidationError,
  CronStore,
  createLocalStorageCronPersistence,
  createMemoryCronPersistence,
  createVfsCronPersistence,
  describeSchedule,
  formatFollowUpMessage,
  isValidCron,
  nextOccurrence,
  occurrencesBetween,
  parseCron,
  postCronEvents,
  type CronDocument,
  type CronEvent,
} from "../src/cron/schedules.ts";
import { createCronTicker, wake } from "../src/cron/wake.ts";
import {
  SCHEDULES_SCHEMA_SQL,
  handleSchedules,
  routeSchedules,
} from "../worker/src/schedules.ts";

const T0 = Date.UTC(2026, 0, 1, 0, 0, 30); // 2026-01-01T00:00:30Z (Thursday)
const MIN = 60_000;

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
// Source scans read the original repo tree (comments + Chinese text intact).
// Node always runs from the repo root (both runners `cd` there), even when
// OA_REPO_ROOT points at the temp build for the skills tests.
const sourceRoot = process.env.OA_SOURCE_ROOT ?? process.cwd();

function sourceOf(relative: string): string {
  try {
    return readFileSync(join(sourceRoot, relative), "utf8");
  } catch {
    return readFileSync(join(repoRoot, relative.replace(/\.tsx?$/, ".js")), "utf8");
  }
}

function makeDeps() {
  const clock = { now: T0 };
  const queue = new AgentQueues<string>();
  const tasks: Array<{ title: string; goal?: string; acceptance?: string[] }> = [];
  const taskSink = {
    async create(input: { title: string; goal?: string; acceptance?: string[] }) {
      tasks.push(input);
      return { id: `task-${tasks.length}` };
    },
  };
  return { clock, queue, tasks, taskSink };
}

// ---------------------------------------------------------------------------
// Layer 1: parser
// ---------------------------------------------------------------------------

test("parses 5-field cron and computes next/occurrences in UTC", () => {
  const parsed = parseCron("*/2 * * * *");
  assert.equal(nextOccurrence(parsed, T0), Date.UTC(2026, 0, 1, 0, 2));
  const window = occurrencesBetween(parsed, T0, T0 + 5 * MIN + 1000);
  assert.deepEqual(window.runs, [Date.UTC(2026, 0, 1, 0, 2), Date.UTC(2026, 0, 1, 0, 4)]);
  assert.equal(window.truncated, false);
});

test("supports lists, ranges, steps, names and macros", () => {
  const list = parseCron("5,15,25-30/5 * * * *");
  assert.deepEqual(list.minutes, [5, 15, 25, 30]);
  assert.deepEqual(parseCron("@daily").minutes, [0]);
  assert.deepEqual(parseCron("@daily").hours, [0]);
  // Monday-Friday at 09:00; Friday -> Monday jump.
  const weekdays = parseCron("0 9 * * MON-FRI");
  assert.equal(nextOccurrence(weekdays, Date.UTC(2026, 0, 1, 10, 0)), Date.UTC(2026, 0, 2, 9, 0));
  assert.equal(nextOccurrence(weekdays, Date.UTC(2026, 0, 2, 10, 0)), Date.UTC(2026, 0, 5, 9, 0));
  // 7 is Sunday as well as 0.
  const sunday = parseCron("0 0 * * 7");
  assert.equal(nextOccurrence(sunday, Date.UTC(2026, 0, 3, 12, 0)), Date.UTC(2026, 0, 4, 0, 0));
});

test("day-of-month and day-of-week use Vixie OR semantics", () => {
  const parsed = parseCron("0 0 1 * 1"); // 1st OR Monday
  const first = nextOccurrence(parsed, Date.UTC(2025, 11, 31, 0, 0));
  assert.equal(first, Date.UTC(2026, 0, 1)); // Thursday the 1st (DOM match)
  assert.equal(nextOccurrence(parsed, first!), Date.UTC(2026, 0, 5)); // Monday
  // A bare `*` on DOW means only DOM is considered.
  assert.equal(nextOccurrence(parseCron("0 0 15 * *"), Date.UTC(2026, 0, 1)), Date.UTC(2026, 0, 15));
});

test("rejects invalid expressions and impossible dates", () => {
  for (const bad of ["", "60 * * * *", "0 0 * *", "0 0 0 * *", "0 0 * 13 *", "*/0 * * * *", "0 0 32 * *"]) {
    assert.equal(isValidCron(bad), false, bad);
    assert.throws(() => parseCron(bad));
  }
  assert.equal(nextOccurrence(parseCron("0 0 31 2 *"), T0), null);
  assert.equal(nextOccurrence(parseCron("0 0 30 2 *"), T0), null);
});

// ---------------------------------------------------------------------------
// Layer 1: store + persistence
// ---------------------------------------------------------------------------

test("creates, lists and deletes plans; runsWhileClosed is fixed false", async () => {
  const persistence = createMemoryCronPersistence();
  const store = await CronStore.open({ persistence, now: () => T0 });
  const plan = await store.create({ cron: "*/2 * * * *", brief: "check CI", title: "CI" });
  assert.equal(plan.runsWhileClosed, false);
  assert.equal(store.list().length, 1);
  assert.equal(store.listEvents(plan.id).length, 1);
  assert.equal(store.listEvents(plan.id)[0].kind, "scheduled");

  await assert.rejects(
    () =>
      store.create({ cron: "* * * * *", brief: "x", runsWhileClosed: true } as any),
    (error: unknown) => error instanceof CronValidationError,
  );
  await assert.rejects(() => store.create({ cron: "not a cron", brief: "x" }), CronExpressionError);

  await store.remove(plan.id);
  assert.equal(store.list().length, 0);
});

test("plans + events survive a reload through the same persistence", async () => {
  const persistence = createMemoryCronPersistence();
  const first = await CronStore.open({ persistence, now: () => T0 });
  const plan = await first.create({ cron: "0 * * * *", brief: "hourly digest" });
  await first.flush();

  const second = await CronStore.open({ persistence, now: () => T0 + 1000 });
  assert.equal(second.list().length, 1);
  assert.equal(second.list()[0].id, plan.id);
  assert.equal(second.list()[0].runsWhileClosed, false);
  assert.equal(second.listEvents(plan.id)[0].kind, "scheduled");
});

test("VFS (OPFS) persistence round-trips plans", async () => {
  const files = new Map<string, string>();
  const vfs = {
    async read(path: string) {
      const value = files.get(path);
      if (value === undefined) throw new Error("ENOENT");
      return value;
    },
    async write(path: string, data: string) {
      files.set(path, data);
    },
    async mkdir() {},
  };
  const persistence = createVfsCronPersistence(vfs, "/workspace/sessions/s1/cron.json");
  const first = await CronStore.open({ persistence, now: () => T0 });
  await first.create({ cron: "@daily", brief: "morning brief" });
  const second = await CronStore.open({ persistence, now: () => T0 });
  assert.equal(second.list().length, 1);
  assert.equal(files.size, 1);
});

test("localStorage shim degrades to memory when storage throws", async () => {
  const throwing = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("blocked");
    },
    removeItem() {},
  };
  const persistence = createLocalStorageCronPersistence("k", { storage: throwing, now: () => T0 });
  const doc: CronDocument = { version: 1, updatedAt: T0, schedules: [], events: [] };
  await persistence.save(doc);
  assert.equal(persistence.durable, false);
  assert.equal((await persistence.load()).schedules.length, 0);
});

test("writer lease makes the store read-only", async () => {
  const store = await CronStore.open({
    persistence: createMemoryCronPersistence(),
    lease: { acquired: false },
    now: () => T0,
  });
  await assert.rejects(() => store.create({ cron: "* * * * *", brief: "x" }));
});

// ---------------------------------------------------------------------------
// Layer 1: wake() after the page was closed
// ---------------------------------------------------------------------------

test("wake() after 5 closed minutes: one catch-up, one missed run", async () => {
  const { clock, queue, tasks, taskSink } = makeDeps();
  const sinkEvents: CronEvent[] = [];
  const store = await CronStore.open({
    persistence: createMemoryCronPersistence(),
    now: () => clock.now,
    eventSink: (events) => {
      sinkEvents.push(...events);
    },
  });
  const plan = await store.create({ cron: "*/2 * * * *", brief: "check CI", title: "CI" });
  clock.now = T0 + 5 * MIN; // 00:05:30; occurrences 00:02 and 00:04 happened while closed

  const report = await wake(store, { queues: queue, tasks: taskSink }, { now: clock.now });
  assert.equal(report.mode, "wake");
  assert.equal(report.due, 1);
  assert.equal(report.ran.length, 1);
  assert.equal(report.missed, 1);
  assert.equal(report.events.filter((event) => event.kind === "catch-up").length, 1);
  assert.equal(report.events.filter((event) => event.kind === "missed").length, 1);

  const after = store.get(plan.id)!;
  assert.equal(after.runsWhileClosed, false);
  assert.equal(after.missedRuns, 1);
  assert.equal(after.lastStatus, "catch-up-running");
  assert.equal(after.lastRunAt, clock.now);
  assert.equal(after.watermarkAt, Date.UTC(2026, 0, 1, 0, 4));
  assert.equal(after.lastTaskId, "task-1");
  assert.equal(tasks.length, 1);
  assert.match(tasks[0].title, /^Cron: CI/);
  assert.match(tasks[0].goal ?? "", /runs only while the tab is open/i);

  const followUps = queue.list("follow-up");
  assert.equal(followUps.length, 1);
  assert.equal(followUps[0].id, `cron:${plan.id}:${Date.UTC(2026, 0, 1, 0, 4)}`);
  assert.match(followUps[0].message, /while the tab was closed/i);
  assert.match(followUps[0].message, /exactly once/i);
  assert.doesNotMatch(followUps[0].message, /background/i);
  assert.equal(sinkEvents.filter((event) => event.kind === "missed").length, 1);

  const view = describeSchedule(after, clock.now);
  assert.equal(view.status, "catch-up running");
  assert.equal(view.missedText, "missed 1 run while closed");
  assert.equal(view.nextRunLabel, "next run — only while this tab is open");

  // A second wake does not duplicate the run.
  clock.now += 1000;
  const second = await wake(store, { queues: queue, tasks: taskSink }, { now: clock.now });
  assert.equal(second.due, 0);
  assert.equal(queue.list("follow-up").length, 1);
  assert.equal(tasks.length, 1);

  await store.settleRun(plan.id);
  assert.equal(store.get(plan.id)!.lastStatus, "ran");
});

test("wake() leaves a plan without overdue runs untouched", async () => {
  const { clock, queue, taskSink } = makeDeps();
  const store = await CronStore.open({ persistence: createMemoryCronPersistence(), now: () => clock.now });
  await store.create({ cron: "0 0 * * *", brief: "midnight" });
  clock.now = T0 + 10 * MIN;
  const report = await wake(store, { queues: queue, tasks: taskSink }, { now: clock.now });
  assert.equal(report.due, 0);
  assert.equal(queue.list().length, 0);
  assert.equal(store.list()[0].missedRuns, 0);
});

test("panel renders the honest copy and tab-bound status labels", async () => {
  const { clock, queue, taskSink } = makeDeps();
  const store = await CronStore.open({ persistence: createMemoryCronPersistence(), now: () => clock.now });
  await store.create({ cron: "*/2 * * * *", brief: "check CI", title: "CI" });
  clock.now = T0 + 5 * MIN;
  await wake(store, { queues: queue, tasks: taskSink }, { now: clock.now });

  const html = renderToStaticMarkup(createElement(CronPanel, { store, now: clock.now }));
  assert.match(html, /关闭标签页即停止 · 最多补跑一次/);
  assert.doesNotMatch(html, /60 秒轮询仅在本页存活时生效/);
  assert.match(html, /catch-up running/);
  assert.match(html, /missed \(tab closed\)/);
  assert.match(html, /missed 1 run while closed/);
  assert.match(html, /next run — only while this tab is open/);
  assert.match(html, /runsWhileClosed: false/);
  assert.doesNotMatch(html, /后台/);
});

// ---------------------------------------------------------------------------
// Layer 1: in-tab 60s ticker
// ---------------------------------------------------------------------------

test("in-tab ticker polls every 60s, fires once while open, and stops on unmount", async () => {
  const { clock, queue, taskSink } = makeDeps();
  const store = await CronStore.open({ persistence: createMemoryCronPersistence(), now: () => clock.now });
  const plan = await store.create({ cron: "* * * * *", brief: "tick task" });

  let handler: (() => void) | null = null;
  let delay = 0;
  let cleared = false;
  const ticker = createCronTicker(
    store,
    { queues: queue, tasks: taskSink },
    {
      now: () => clock.now,
      setIntervalImpl: (fn, ms) => {
        handler = fn;
        delay = ms;
        return 7;
      },
      clearIntervalImpl: () => {
        cleared = true;
      },
    },
  );

  ticker.start();
  assert.equal(delay, 60_000);
  assert.equal(ticker.isRunning, true);

  clock.now = Date.UTC(2026, 0, 1, 0, 1, 5);
  (handler as unknown as () => void)();
  await store.flush();
  assert.equal(queue.list("follow-up").length, 1);
  assert.equal(store.get(plan.id)!.lastStatus, "ran");

  // Same minute: no duplicate.
  await ticker.tick();
  assert.equal(queue.list("follow-up").length, 1);

  ticker.stop();
  assert.equal(cleared, true);
  assert.equal(ticker.isRunning, false);
});

// ---------------------------------------------------------------------------
// Layer 2: Worker handler stores rows, never executes
// ---------------------------------------------------------------------------

function fakeD1(selectResults: Array<Record<string, unknown>> = []) {
  const inserted: Array<{ sql: string; values: unknown[] }> = [];
  const db = {
    inserted,
    prepare(sql: string) {
      let values: unknown[] = [];
      const statement = {
        bind(...bound: unknown[]) {
          values = bound;
          return statement;
        },
        async run() {
          inserted.push({ sql, values });
          return {};
        },
        async all<T = Record<string, unknown>>() {
          return { results: selectResults as unknown as T[] };
        },
      };
      return statement;
    },
  };
  return db;
}

function jsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("Worker D1: plan create writes a scheduled row; no execution API", async () => {
  const db = fakeD1();
  const res = await handleSchedules(
    jsonRequest("http://worker.local/api/schedules", "POST", {
      id: "plan-1",
      cron: "*/5 * * * *",
      brief: "summarize CI",
      runsWhileClosed: false,
    }),
    { DB: db },
    { now: () => T0 },
  );
  assert.equal(res.status, 201);
  assert.equal(db.inserted.length, 2);
  assert.match(db.inserted[0].sql, /INSERT INTO cron_schedules/);
  assert.match(db.inserted[1].sql, /INSERT INTO cron_schedule_events/);
  assert.ok(db.inserted[1].values.includes("scheduled"));
  assert.ok(db.inserted[1].values.includes("plan-1"));
  assert.match(String(db.inserted[1].values.at(-1)), /Worker stores only/);
});

test("Worker D1: rejects runsWhileClosed=true and unknown event kinds", async () => {
  const db = fakeD1();
  const bad = await handleSchedules(
    jsonRequest("http://worker.local/api/schedules", "POST", {
      id: "plan-2",
      cron: "* * * * *",
      brief: "x",
      runsWhileClosed: true,
    }),
    { DB: db },
  );
  assert.equal(bad.status, 400);
  assert.equal(db.inserted.length, 0);

  const unknown = await handleSchedules(
    jsonRequest("http://worker.local/api/schedules/events", "POST", {
      events: [{ scheduleId: "plan-1", kind: "started", recordedAt: T0 }],
    }),
    { DB: db },
  );
  assert.equal(unknown.status, 400);
});

test("Worker D1: stores ran/missed/catch-up as one row each and lists plans/events", async () => {
  const db = fakeD1([
    {
      id: "plan-1",
      cron: "*/5 * * * *",
      brief: "summarize CI",
      title: "CI",
      runs_while_closed: 0,
      enabled: 1,
      created_at: T0,
      updated_at: T0,
      last_run_at: T0 + 5 * MIN,
      missed_runs: 1,
    },
  ]);
  const post = await handleSchedules(
    jsonRequest("http://worker.local/api/schedules/events", "POST", {
      events: [
        { scheduleId: "plan-1", kind: "ran", recordedAt: T0 + MIN },
        { scheduleId: "plan-1", kind: "missed", scheduledFor: T0 + 2 * MIN, recordedAt: T0 + 5 * MIN },
        { scheduleId: "plan-1", kind: "catch-up", scheduledFor: T0 + 4 * MIN, recordedAt: T0 + 5 * MIN },
      ],
    }),
    { DB: db },
    { now: () => T0 + 5 * MIN },
  );
  assert.equal(post.status, 201);
  assert.deepEqual(await post.json(), { stored: 3 });

  const eventRows = db.inserted.filter((row) => row.sql.includes("cron_schedule_events"));
  assert.equal(eventRows.length, 3);
  assert.deepEqual(
    eventRows.map((row) => row.values[1]).sort(),
    ["catch-up", "missed", "ran"],
  );

  const list = await handleSchedules(jsonRequest("http://worker.local/api/schedules", "GET"), { DB: db });
  assert.equal(list.status, 200);
  const body = (await list.json()) as { schedules: Array<Record<string, unknown>> };
  assert.equal(body.schedules[0].runsWhileClosed, false);
  assert.equal(body.schedules[0].missedRuns, 1);

  const events = await handleSchedules(
    jsonRequest("http://worker.local/api/schedules/plan-1/events?limit=10", "GET"),
    { DB: db },
  );
  assert.equal(events.status, 200);
});

test("Worker routing: OPTIONS, 503 without DB, schema, DELETE, route hook", async () => {
  const options = await handleSchedules(
    new Request("http://worker.local/api/schedules", { method: "OPTIONS" }),
    {},
  );
  assert.equal(options.status, 204);

  const noDb = await handleSchedules(new Request("http://worker.local/api/schedules", { method: "GET" }), {});
  assert.equal(noDb.status, 503);

  const schema = await handleSchedules(new Request("http://worker.local/api/schedules/_schema"), {});
  assert.equal(schema.status, 200);
  assert.match(SCHEDULES_SCHEMA_SQL, /runs_while_closed INTEGER NOT NULL DEFAULT 0 CHECK \(runs_while_closed = 0\)/);
  assert.match(SCHEDULES_SCHEMA_SQL, /kind IN \('scheduled','ran','missed','catch-up'\)/);

  const db = fakeD1();
  const deleted = await handleSchedules(
    new Request("http://worker.local/api/schedules/plan-1", { method: "DELETE" }),
    { DB: db },
  );
  assert.equal(deleted.status, 200);
  assert.match(db.inserted[0].sql, /DELETE FROM cron_schedules/);

  assert.equal(await routeSchedules(new Request("http://worker.local/other")), null);
  assert.ok((await routeSchedules(new Request("http://worker.local/api/schedules"), {})) instanceof Response);
});

test("Worker source has no execution primitives (stores plans/logs only)", () => {
  const source = sourceOf("worker/src/schedules.ts");
  for (const forbidden of ["async scheduled(", ".alarm(", "DurableObject", "setInterval(", "setTimeout(", "ctx.waitUntil"]) {
    assert.equal(source.includes(forbidden), false, `worker must not contain ${forbidden}`);
  }
  assert.match(source, /ONLY stores plans and run logs/);
  assert.match(source, /never executes a plan/);
});

// ---------------------------------------------------------------------------
// Layer 3: honest copy
// ---------------------------------------------------------------------------

test("all cron files state the page must stay open; no background claims", () => {
  const files = [
    "src/cron/schedules.ts",
    "src/cron/wake.ts",
    "src/ui/CronPanel.tsx",
    "worker/src/schedules.ts",
  ];
  const forbidden =
    /后台运行|后台补跑|backgroun?d execution|runs? in the background|continues? (to )?run (when|after) (the )?(tab|page) (is )?closed|关页后(仍|继续)/i;

  for (const file of files) {
    const source = sourceOf(file);
    assert.doesNotMatch(source, forbidden, file);
    assert.ok(
      /runsWhileClosed|runs_while_closed|page closed|page-closed/i.test(source),
      `${file} must state the closed-page boundary`,
    );
  }

  assert.match(sourceOf("src/ui/CronPanel.tsx"), /关闭标签页即停止/);
  assert.match(sourceOf("src/cron/wake.ts"), /60s ticker/);
  assert.equal(describeSchedule({ ...makeSchedule(), missedRuns: 0 }, T0).honestyLabel, "runsWhileClosed: false — page closed = no run");
});

function makeSchedule() {
  return {
    id: "plan-1",
    title: "CI",
    cron: "*/2 * * * *",
    brief: "check CI",
    runsWhileClosed: false as const,
    enabled: true,
    createdAt: T0,
    updatedAt: T0,
    watermarkAt: T0,
    lastRunAt: null,
    missedRuns: 0,
    lastStatus: null,
    lastTaskId: null,
  };
}

test("follow-up brief and event relay wording never promise a closed-page run", async () => {
  const message = formatFollowUpMessage(
    { title: "CI", cron: "*/2 * * * *", brief: "check CI" },
    Date.UTC(2026, 0, 1, 0, 4),
    1,
    "wake",
  );
  assert.match(message, /while the tab was closed/);
  assert.match(message, /exactly once/);
  assert.match(message, /1 other overdue run was marked missed/);
  assert.doesNotMatch(message, /background/i);

  let capturedRef: { value: { url: string; body: any } | null } = { value: null };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    capturedRef.value = { url, body: JSON.parse(String(init.body)) };
    return new Response("{}", { status: 201 });
  }) as unknown as typeof fetch;
  const ok = await postCronEvents(
    "http://worker.local/api/schedules/events",
    [makeEvent("catch-up"), makeEvent("missed"), makeEvent("scheduled")],
    fetchImpl,
  );
  assert.equal(ok, true);
  const captured = capturedRef.value as unknown as { url: string; body: any };
  // `scheduled` is already written by the Worker plan upsert; relay skips it.
  assert.equal(captured.body.events.length, 2);
  assert.equal(captured.body.events[0].kind, "catch-up");
});

function makeEvent(kind: "catch-up" | "missed" | "scheduled"): CronEvent {
  return {
    id: `e-${kind}`,
    scheduleId: "plan-1",
    kind,
    at: T0,
    scheduledFor: T0,
    taskId: null,
    detail: "test",
  };
}