/**
 * Worker-side cron plan/log storage (Wave 2 P10).
 *
 * The Worker ONLY stores plans and run logs in D1. It never executes a plan:
 * there is no cron trigger, no `scheduled()` export, no Durable Object alarm and
 * no queue consumer here. A page-closed plan does not run; the browser tab is
 * the only executor (see `src/cron/wake.ts`).
 *
 * Rows:
 *   cron_schedules        one row per plan (runs_while_closed is constrained to 0)
 *   cron_schedule_events  one row per event: scheduled | ran | missed | catch-up
 *
 * Routes:
 *   GET    /api/schedules                list plans
 *   POST   /api/schedules                upsert a plan; writes a `scheduled` event
 *   DELETE /api/schedules/:id            remove a plan (event log is kept)
 *   POST   /api/schedules/events         append run events (batch)
 *   GET    /api/schedules/:id/events     recent events for one plan
 *   GET    /api/schedules/_schema        DDL for operators
 *
 * Deployment is out of scope for this wave; see the report for how to verify
 * the D1 rows after a deploy.
 */

interface D1PreparedLike {
  bind(...values: unknown[]): D1PreparedLike;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
}

interface D1DatabaseLike {
  prepare(sql: string): D1PreparedLike;
}

export interface SchedulesEnv {
  /** Existing logs D1 binding; missing means the endpoints answer 503. */
  DB?: D1DatabaseLike;
  /** CORS origin; defaults to "*" (no credentials are used). */
  SCHEDULES_ORIGIN?: string;
}

export interface SchedulesDeps {
  now?: () => number;
}

export const SCHEDULES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cron_schedules (
  id                TEXT    PRIMARY KEY,
  cron              TEXT    NOT NULL,
  brief             TEXT    NOT NULL,
  title             TEXT,
  runs_while_closed INTEGER NOT NULL DEFAULT 0 CHECK (runs_while_closed = 0),
  enabled           INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  last_run_at       INTEGER,
  missed_runs       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS cron_schedule_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id   TEXT    NOT NULL,
  kind          TEXT    NOT NULL CHECK (kind IN ('scheduled','ran','missed','catch-up')),
  scheduled_for INTEGER,
  recorded_at   INTEGER NOT NULL,
  task_id       TEXT,
  detail        TEXT
);

CREATE INDEX IF NOT EXISTS idx_cron_events_schedule
  ON cron_schedule_events(schedule_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_cron_events_kind
  ON cron_schedule_events(kind, recorded_at DESC);
`;

export const CRON_EVENT_KINDS = ["scheduled", "ran", "missed", "catch-up"] as const;
export type CronEventKind = (typeof CRON_EVENT_KINDS)[number];

interface PlanInput {
  id: string;
  cron: string;
  brief: string;
  title?: string;
  enabled?: boolean;
  createdAt?: number;
  updatedAt?: number;
}

interface EventInput {
  scheduleId: string;
  kind: CronEventKind;
  scheduledFor?: number | null;
  recordedAt?: number;
  taskId?: string | null;
  detail?: string | null;
}

const ROUTE = "/api/schedules";
const MAX_BATCH = 100;

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function cors(env: SchedulesEnv): Record<string, string> {
  return {
    "access-control-allow-origin": env.SCHEDULES_ORIGIN || "*",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "accept, content-type, x-oa-session, x-trace-id",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}

function isCronLike(raw: string): boolean {
  const value = raw.trim();
  if (!value) return false;
  if (value.startsWith("@")) {
    return ["@yearly", "@annually", "@monthly", "@weekly", "@daily", "@midnight", "@hourly"].includes(
      value.toLowerCase(),
    );
  }
  const fields = value.split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((field) => /^[0-9A-Za-z*,/\-]+$/.test(field));
}

function isKind(value: unknown): value is CronEventKind {
  return typeof value === "string" && (CRON_EVENT_KINDS as readonly string[]).includes(value);
}

function toInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function text(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  return value.slice(0, limit);
}

function normalizePlan(body: unknown, now: number): PlanInput | { error: string } {
  if (!body || typeof body !== "object") return { error: "body must be a JSON object" };
  const raw = body as Record<string, unknown>;
  if (raw.runsWhileClosed === true) {
    return { error: "runsWhileClosed must be false: the page must stay open; the Worker never executes" };
  }
  const id = text(raw.id, 200)?.trim() ?? "";
  const cron = text(raw.cron, 200)?.trim() ?? "";
  const brief = text(raw.brief, 4000)?.trim() ?? "";
  if (!id) return { error: "id is required" };
  if (!isCronLike(cron)) return { error: `invalid cron expression: ${cron || "(empty)"}` };
  if (!brief) return { error: "brief is required" };
  return {
    id,
    cron,
    brief,
    title: text(raw.title, 200) ?? undefined,
    enabled: raw.enabled !== false,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? toInt(raw.createdAt) : now,
    updatedAt: now,
  };
}

function normalizeEvent(body: unknown, now: number): EventInput | { error: string } {
  if (!body || typeof body !== "object") return { error: "event must be an object" };
  const raw = body as Record<string, unknown>;
  const scheduleId = text(raw.scheduleId, 200)?.trim() ?? "";
  if (!scheduleId) return { error: "scheduleId is required" };
  if (!isKind(raw.kind)) {
    return { error: `kind must be one of ${CRON_EVENT_KINDS.join(", ")}` };
  }
  return {
    scheduleId,
    kind: raw.kind,
    scheduledFor: Number.isFinite(Number(raw.scheduledFor)) ? toInt(raw.scheduledFor) : null,
    recordedAt: Number.isFinite(Number(raw.recordedAt)) ? toInt(raw.recordedAt) : now,
    taskId: text(raw.taskId, 200),
    detail: text(raw.detail, 1000),
  };
}

async function insertEvent(db: D1DatabaseLike, event: EventInput): Promise<void> {
  await db
    .prepare(
      `INSERT INTO cron_schedule_events
         (schedule_id, kind, scheduled_for, recorded_at, task_id, detail)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      event.scheduleId,
      event.kind,
      event.scheduledFor ?? null,
      event.recordedAt ?? Date.now(),
      event.taskId ?? null,
      event.detail ?? null,
    )
    .run();
}

async function readJson(request: Request): Promise<unknown> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) throw new Error("content-type must be application/json");
  return request.json();
}

export async function handleSchedules(
  request: Request,
  env: SchedulesEnv = {},
  deps: SchedulesDeps = {},
): Promise<Response> {
  const corsHeaders = cors(env);
  const now = (deps.now ?? Date.now)();
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (url.pathname !== ROUTE && !url.pathname.startsWith(`${ROUTE}/`)) {
    return json({ code: "NOT_FOUND", error: "not a schedules route" }, 404, corsHeaders);
  }

  if (url.pathname === `${ROUTE}/_schema`) {
    if (method !== "GET") return json({ code: "METHOD_NOT_ALLOWED" }, 405, corsHeaders);
    return json({ sql: SCHEDULES_SCHEMA_SQL }, 200, corsHeaders);
  }

  const db = env.DB;
  if (!db) {
    return json(
      { code: "SCHEDULES_DB_MISSING", error: "D1 binding DB is not configured; plans/logs are not stored" },
      503,
      corsHeaders,
    );
  }

  try {
    // /api/schedules/events
    if (url.pathname === `${ROUTE}/events`) {
      if (method !== "POST") return json({ code: "METHOD_NOT_ALLOWED" }, 405, corsHeaders);
      const body = (await readJson(request)) as { events?: unknown };
      if (!Array.isArray(body.events)) {
        return json({ code: "EINVAL", error: "events must be an array" }, 400, corsHeaders);
      }
      if (body.events.length > MAX_BATCH) {
        return json({ code: "EINVAL", error: `at most ${MAX_BATCH} events per batch` }, 400, corsHeaders);
      }
      const events: EventInput[] = [];
      for (const value of body.events) {
        const normalized = normalizeEvent(value, now);
        if ("error" in normalized) {
          return json({ code: "EINVAL", error: normalized.error }, 400, corsHeaders);
        }
        events.push(normalized);
      }
      for (const event of events) await insertEvent(db, event);
      return json({ stored: events.length }, 201, corsHeaders);
    }

    // /api/schedules
    if (url.pathname === ROUTE) {
      if (method === "GET") {
        const rows = await db
          .prepare(
            `SELECT id, cron, brief, title, runs_while_closed, enabled, created_at, updated_at,
                    last_run_at, missed_runs
               FROM cron_schedules ORDER BY created_at DESC`,
          )
          .all<Record<string, unknown>>();
        const schedules = (rows.results ?? []).map((row) => ({
          id: String(row.id),
          cron: String(row.cron),
          brief: String(row.brief),
          title: row.title == null ? null : String(row.title),
          runsWhileClosed: false,
          enabled: Number(row.enabled) !== 0,
          createdAt: Number(row.created_at) || 0,
          updatedAt: Number(row.updated_at) || 0,
          lastRunAt: row.last_run_at == null ? null : Number(row.last_run_at),
          missedRuns: Number(row.missed_runs) || 0,
        }));
        return json({ schedules }, 200, corsHeaders);
      }
      if (method === "POST") {
        const body = await readJson(request);
        const plan = normalizePlan(body, now);
        if ("error" in plan) return json({ code: "EINVAL", error: plan.error }, 400, corsHeaders);
        await db
          .prepare(
            `INSERT INTO cron_schedules
               (id, cron, brief, title, runs_while_closed, enabled, created_at, updated_at, last_run_at, missed_runs)
             VALUES (?, ?, ?, ?, 0, ?, ?, ?, NULL, 0)
             ON CONFLICT(id) DO UPDATE SET
               cron = excluded.cron,
               brief = excluded.brief,
               title = excluded.title,
               enabled = excluded.enabled,
               updated_at = excluded.updated_at`,
          )
          .bind(
            plan.id,
            plan.cron,
            plan.brief,
            plan.title ?? null,
            plan.enabled === false ? 0 : 1,
            plan.createdAt ?? now,
            plan.updatedAt ?? now,
          )
          .run();
        await insertEvent(db, {
          scheduleId: plan.id,
          kind: "scheduled",
          scheduledFor: null,
          recordedAt: now,
          taskId: null,
          detail: "plan upserted (Worker stores only; execution is in the open tab)",
        });
        return json({ schedule: { id: plan.id, cron: plan.cron, brief: plan.brief, runsWhileClosed: false } }, 201, corsHeaders);
      }
      return json({ code: "METHOD_NOT_ALLOWED" }, 405, corsHeaders);
    }

    // /api/schedules/:id/events
    const eventsMatch = url.pathname.match(/^\/api\/schedules\/([^/]+)\/events$/);
    if (eventsMatch) {
      if (method !== "GET") return json({ code: "METHOD_NOT_ALLOWED" }, 405, corsHeaders);
      const scheduleId = decodeURIComponent(eventsMatch[1]);
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      const rows = await db
        .prepare(
          `SELECT id, schedule_id, kind, scheduled_for, recorded_at, task_id, detail
             FROM cron_schedule_events
            WHERE schedule_id = ?
            ORDER BY recorded_at DESC, id DESC
            LIMIT ?`,
        )
        .bind(scheduleId, limit)
        .all<Record<string, unknown>>();
      const events = (rows.results ?? []).map((row) => ({
        id: Number(row.id) || 0,
        scheduleId: String(row.schedule_id),
        kind: String(row.kind),
        scheduledFor: row.scheduled_for == null ? null : Number(row.scheduled_for),
        recordedAt: Number(row.recorded_at) || 0,
        taskId: row.task_id == null ? null : String(row.task_id),
        detail: row.detail == null ? null : String(row.detail),
      }));
      return json({ events }, 200, corsHeaders);
    }

    // /api/schedules/:id
    const idMatch = url.pathname.match(/^\/api\/schedules\/([^/]+)$/);
    if (idMatch) {
      if (method !== "DELETE") return json({ code: "METHOD_NOT_ALLOWED" }, 405, corsHeaders);
      const id = decodeURIComponent(idMatch[1]);
      await db.prepare("DELETE FROM cron_schedules WHERE id = ?").bind(id).run();
      return json({ deleted: true, id }, 200, corsHeaders);
    }

    return json({ code: "NOT_FOUND", error: "unknown schedules route" }, 404, corsHeaders);
  } catch (error) {
    return json({ code: "EINVAL", error: error instanceof Error ? error.message : String(error) }, 400, corsHeaders);
  }
}

/**
 * Router hook mirroring `routeCodeProxy`: returns null for non-schedule paths
 * so the existing Worker routing continues untouched.
 */
export async function routeSchedules(
  request: Request,
  env: SchedulesEnv = {},
  deps: SchedulesDeps = {},
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== ROUTE && !url.pathname.startsWith(`${ROUTE}/`)) return null;
  return handleSchedules(request, env, deps);
}