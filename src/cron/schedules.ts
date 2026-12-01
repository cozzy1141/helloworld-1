/**
 * Cron schedules for the in-tab scheduler (Wave 2 P10).
 *
 * HONESTY CONTRACT — the page must stay open:
 *   A schedule is evaluated only by the 60s ticker in `wake.ts` while this tab
 *   is open. Page closed = no run. There is no service worker, no Periodic
 *   Background Sync, no Worker cron trigger and no Durable Object alarm behind
 *   this module. On reopen `wake()` performs at most ONE catch-up per plan and
 *   every other overdue occurrence is marked "missed (tab closed)".
 *   `runsWhileClosed` is therefore the literal `false`, not a preference.
 *
 * Cron syntax: standard 5 fields, evaluated in UTC, Vixie day-of-month /
 * day-of-week OR semantics. Field syntax follows cron-parser/croner
 * (`*`, `a`, `a-b`, `a-b/n`, `* /n`, lists) but no third-party code is copied.
 *
 * Storage follows the Phase 2 task-store rules: one persistence object, a
 * single serialized write queue, and a caller-supplied writer lease. The
 * localStorage shim mirrors B-group's `TaskStore`; the VFS variant stores next
 * to the session workspace (OPFS-backed once the VFS is mounted).
 *
 * Pure module: no DOM access at module scope, no timers, no network.
 */

import { activeSecretValues, redactSecrets } from "../execution/secret-redaction.ts";

// ---------------------------------------------------------------------------
// Cron expression parser
// ---------------------------------------------------------------------------

export class CronExpressionError extends Error {
  readonly code = "ECRON";
  constructor(message: string) {
    super(message);
    this.name = "CronExpressionError";
  }
}

export interface ParsedCron {
  readonly expression: string;
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: readonly number[];
  readonly months: readonly number[];
  readonly daysOfWeek: readonly number[];
  /** True when the DOM field was not `*` (Vixie OR semantics need this). */
  readonly domRestricted: boolean;
  /** True when the DOW field was not `*`. */
  readonly dowRestricted: boolean;
}

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const WEEKDAY_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const MINUTE_LIMIT = 60;
const HOUR_LIMIT = 24;
const DOM_MAX = 31;
const MONTH_MAX = 12;
const DOW_MAX = 7;
const MAX_SCAN_DAYS = 366 * 8 + 2;
export const MAX_OCCURRENCES = 512;

const parseCache = new Map<string, ParsedCron>();

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  names?: Record<string, number>;
  /** Map the raw value (e.g. 7 -> 0 for Sunday) after range expansion. */
  normalize?: (value: number) => number;
}

function parseField(raw: string, spec: FieldSpec): { values: number[]; restricted: boolean } {
  const { name, min, max } = spec;
  if (raw === "") throw new CronExpressionError(`${name} 字段为空`);
  const values = new Set<number>();
  // Vixie semantics: only a bare `*` is unrestricted; `*/2` or `0-59` count as
  // restricted for the day-of-month / day-of-week OR rule.
  const restricted = raw.trim() !== "*";

  for (const segment of raw.split(",")) {
    if (segment === "") throw new CronExpressionError(`${name} 字段含空列表项`);
    const stepParts = segment.split("/");
    if (stepParts.length > 2) throw new CronExpressionError(`${name} 字段的步长写法无效: ${segment}`);
    const base = stepParts[0];
    const hasStep = stepParts.length === 2;
    const step = hasStep ? parsePositiveInt(stepParts[1], `${name} 步长`) : 1;

    let start: number;
    let end: number;

    if (base === "*") {
      start = min;
      end = max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2) throw new CronExpressionError(`${name} 范围写法无效: ${base}`);
      start = resolveValue(bounds[0], spec, `${name} 范围起点`);
      end = resolveValue(bounds[1], spec, `${name} 范围终点`);
      if (start > end) throw new CronExpressionError(`${name} 范围起点大于终点: ${base}`);
    } else {
      start = resolveValue(base, spec, name);
      // `5/10` means "starting at 5, every 10 up to the max" (croner/cron-parser).
      end = hasStep ? max : start;
    }

    if (start < min || end > max) {
      throw new CronExpressionError(`${name} 超出范围 ${min}-${max}: ${base}`);
    }
    for (let value = start; value <= end; value += step) {
      const mapped = spec.normalize ? spec.normalize(value) : value;
      if (mapped < min || mapped > max) {
        throw new CronExpressionError(`${name} 归一化后超出范围: ${value}`);
      }
      values.add(mapped);
    }
  }

  if (values.size === 0) throw new CronExpressionError(`${name} 没有有效取值: ${raw}`);
  return { values: [...values].sort((a, b) => a - b), restricted };
}

function resolveValue(token: string, spec: FieldSpec, label: string): number {
  const trimmed = token.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const named = spec.names?.[trimmed.toUpperCase()];
  if (named !== undefined) return named;
  throw new CronExpressionError(`${label} 不是数字或名称: ${token}`);
}

function parsePositiveInt(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) throw new CronExpressionError(`${label} 不是正整数: ${raw}`);
  const value = Number(raw);
  if (value <= 0) throw new CronExpressionError(`${label} 必须大于 0: ${raw}`);
  return value;
}

/** Parse a 5-field cron expression (or an `@daily`-style macro). */
export function parseCron(expression: string): ParsedCron {
  if (typeof expression !== "string") throw new CronExpressionError("cron 表达式必须是字符串");
  const key = expression.trim().replace(/\s+/g, " ");
  if (!key) throw new CronExpressionError("cron 表达式为空");
  const cached = parseCache.get(key);
  if (cached) return cached;

  const expanded = MACROS[key.toLowerCase()] ?? key;
  const fields = expanded.split(" ");
  if (fields.length !== 5) {
    throw new CronExpressionError(
      `cron 表达式需要 5 个字段（分 时 日 月 周），收到 ${fields.length} 个: ${key}`,
    );
  }

  const minute = parseField(fields[0], { name: "分钟", min: 0, max: MINUTE_LIMIT - 1 });
  const hour = parseField(fields[1], { name: "小时", min: 0, max: HOUR_LIMIT - 1 });
  const dom = parseField(fields[2], { name: "日", min: 1, max: DOM_MAX });
  const month = parseField(fields[3], { name: "月", min: 1, max: MONTH_MAX, names: MONTH_NAMES });
  const dow = parseField(fields[4], {
    name: "周",
    min: 0,
    max: DOW_MAX,
    names: WEEKDAY_NAMES,
    normalize: (value) => (value === 7 ? 0 : value),
  });

  const parsed: ParsedCron = Object.freeze({
    expression: key,
    minutes: Object.freeze(minute.values),
    hours: Object.freeze(hour.values),
    daysOfMonth: Object.freeze(dom.values),
    months: Object.freeze(month.values),
    daysOfWeek: Object.freeze(dow.values),
    domRestricted: dom.restricted,
    dowRestricted: dow.restricted,
  });
  parseCache.set(key, parsed);
  return parsed;
}

export function isValidCron(expression: string): boolean {
  try {
    parseCron(expression);
    return true;
  } catch {
    return false;
  }
}

function dayMatches(parsed: ParsedCron, year: number, month: number, day: number): boolean {
  const domMatch = parsed.daysOfMonth.includes(day);
  const dowMatch = parsed.daysOfWeek.includes(new Date(Date.UTC(year, month - 1, day)).getUTCDay());
  if (parsed.domRestricted && parsed.dowRestricted) return domMatch || dowMatch;
  if (parsed.domRestricted) return domMatch;
  if (parsed.dowRestricted) return dowMatch;
  return true;
}

/** First matching minute strictly after `afterMs` (UTC), or null. */
export function nextOccurrence(parsed: ParsedCron, afterMs: number): number | null {
  if (!Number.isFinite(afterMs)) throw new CronExpressionError("时间戳无效");
  const after = Math.floor(afterMs / 60_000) * 60_000;
  let year = new Date(after).getUTCFullYear();
  let month = new Date(after).getUTCMonth() + 1;
  let day = new Date(after).getUTCDate();

  for (let scanned = 0; scanned < MAX_SCAN_DAYS; scanned++) {
    if (parsed.months.includes(month) && dayMatches(parsed, year, month, day)) {
      for (const hour of parsed.hours) {
        for (const minute of parsed.minutes) {
          const candidate = Date.UTC(year, month - 1, day, hour, minute);
          if (candidate > afterMs) return candidate;
        }
      }
    }
    const nextDay = new Date(Date.UTC(year, month - 1, day + 1));
    year = nextDay.getUTCFullYear();
    month = nextDay.getUTCMonth() + 1;
    day = nextDay.getUTCDate();
  }
  return null;
}

export interface OccurrenceWindow {
  runs: number[];
  /** True when the window held more than `limit` runs (missed count clipped). */
  truncated: boolean;
}

/** All matching minutes in `(afterMs, throughMs]`, capped at `limit`. */
export function occurrencesBetween(
  parsed: ParsedCron,
  afterMs: number,
  throughMs: number,
  limit = MAX_OCCURRENCES,
): OccurrenceWindow {
  const runs: number[] = [];
  if (!(throughMs > afterMs)) return { runs, truncated: false };
  let cursor = nextOccurrence(parsed, afterMs);
  while (cursor !== null && cursor <= throughMs) {
    if (runs.length >= limit) return { runs, truncated: true };
    runs.push(cursor);
    cursor = nextOccurrence(parsed, cursor);
  }
  return { runs, truncated: false };
}

// ---------------------------------------------------------------------------
// Schedule records
// ---------------------------------------------------------------------------

/** The only possible value: this scheduler never runs while the page is closed. */
export type RunsWhileClosed = false;

export type CronRunStatus = "scheduled" | "ran" | "missed" | "catch-up-running";

export interface CronSchedule {
  id: string;
  title: string;
  /** 5-field cron expression, UTC. */
  cron: string;
  /** Brief handed to the agent for each run. */
  brief: string;
  /** Literal false: page closed = no run. */
  runsWhileClosed: RunsWhileClosed;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  /** Last occurrence that was consumed by an evaluation. */
  watermarkAt: number;
  lastRunAt: number | null;
  /** Overdue occurrences that were NOT replayed. */
  missedRuns: number;
  lastStatus: CronRunStatus | null;
  lastTaskId: string | null;
}

export interface CreateScheduleInput {
  cron: string;
  brief: string;
  title?: string;
  enabled?: boolean;
}

export class CronValidationError extends Error {
  readonly code = "EINVAL";
  constructor(message: string) {
    super(message);
    this.name = "CronValidationError";
  }
}

let scheduleSeq = 0;

export function newScheduleId(now: number = Date.now()): string {
  scheduleSeq = (scheduleSeq + 1) % 1_000_000;
  return `cron-${now.toString(36)}-${scheduleSeq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// Events (D1-compatible rows)
// ---------------------------------------------------------------------------

export type CronEventKind = "scheduled" | "ran" | "missed" | "catch-up";

export const CRON_EVENT_KINDS: readonly CronEventKind[] = ["scheduled", "ran", "missed", "catch-up"];

export interface CronEvent {
  id: string;
  scheduleId: string;
  kind: CronEventKind;
  /** When the event was recorded. */
  at: number;
  /** The cron occurrence this event refers to (ms), when applicable. */
  scheduledFor?: number;
  taskId?: string | null;
  detail?: string;
}

export type CronEventSink = (events: readonly CronEvent[]) => void | Promise<void>;

export interface CronDocument {
  version: 1;
  updatedAt: number;
  schedules: CronSchedule[];
  events: CronEvent[];
}

// ---------------------------------------------------------------------------
// Persistence (same rules as the B-group TaskStore)
// ---------------------------------------------------------------------------

export interface CronPersistence {
  readonly kind: string;
  readonly durable: boolean;
  load(): Promise<CronDocument>;
  save(document: CronDocument): Promise<void>;
}

const DOC_VERSION = 1;
export const MAX_PERSISTED_EVENTS = 200;

function emptyDocument(now: number): CronDocument {
  return { version: DOC_VERSION, updatedAt: now, schedules: [], events: [] };
}

export function serializeCronDocument(document: CronDocument): string {
  const secrets = activeSecretValues();
  const scrubbed: CronDocument = {
    ...document,
    schedules: document.schedules.map((schedule) => ({
      ...schedule,
      title: redactSecrets(schedule.title, secrets).text,
      brief: redactSecrets(schedule.brief, secrets).text,
    })),
    events: document.events.map((event) =>
      event.detail === undefined ? event : { ...event, detail: redactSecrets(event.detail, secrets).text },
    ),
  };
  return JSON.stringify(scrubbed);
}

export function parseCronDocument(raw: string | null | undefined, now = Date.now()): CronDocument {
  if (!raw) return emptyDocument(now);
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return emptyDocument(now);
  }
  if (!value || typeof value !== "object") return emptyDocument(now);
  const doc = value as Partial<CronDocument>;
  const schedules = Array.isArray(doc.schedules)
    ? doc.schedules.map(normalizeSchedule).filter((item): item is CronSchedule => item !== null)
    : [];
  const events = Array.isArray(doc.events)
    ? doc.events.map(normalizeEvent).filter((item): item is CronEvent => item !== null)
    : [];
  return {
    version: DOC_VERSION,
    updatedAt: typeof doc.updatedAt === "number" ? doc.updatedAt : now,
    schedules,
    events: events.slice(-MAX_PERSISTED_EVENTS),
  };
}

function normalizeSchedule(value: unknown): CronSchedule | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<CronSchedule>;
  if (typeof raw.id !== "string" || typeof raw.cron !== "string" || !isValidCron(raw.cron)) return null;
  const brief = typeof raw.brief === "string" ? raw.brief : "";
  if (!brief.trim()) return null;
  const createdAt = typeof raw.createdAt === "number" ? raw.createdAt : Date.now();
  const lastStatus = raw.lastStatus;
  return {
    id: raw.id,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title : brief.slice(0, 60),
    cron: raw.cron,
    brief,
    runsWhileClosed: false,
    enabled: raw.enabled !== false,
    createdAt,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : createdAt,
    watermarkAt: typeof raw.watermarkAt === "number" ? raw.watermarkAt : createdAt,
    lastRunAt: typeof raw.lastRunAt === "number" ? raw.lastRunAt : null,
    missedRuns:
      typeof raw.missedRuns === "number" && raw.missedRuns > 0 ? Math.floor(raw.missedRuns) : 0,
    lastStatus:
      lastStatus === "scheduled" ||
      lastStatus === "ran" ||
      lastStatus === "missed" ||
      lastStatus === "catch-up-running"
        ? lastStatus
        : null,
    lastTaskId: typeof raw.lastTaskId === "string" ? raw.lastTaskId : null,
  };
}

function normalizeEvent(value: unknown): CronEvent | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<CronEvent>;
  if (typeof raw.scheduleId !== "string" || typeof raw.at !== "number") return null;
  if (!CRON_EVENT_KINDS.includes(raw.kind as CronEventKind)) return null;
  return {
    id: typeof raw.id === "string" ? raw.id : `evt-${raw.at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    scheduleId: raw.scheduleId,
    kind: raw.kind as CronEventKind,
    at: raw.at,
    ...(typeof raw.scheduledFor === "number" ? { scheduledFor: raw.scheduledFor } : {}),
    taskId: typeof raw.taskId === "string" ? raw.taskId : null,
    ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
  };
}

function cloneSchedule(schedule: CronSchedule): CronSchedule {
  return { ...schedule };
}

function cloneEvent(event: CronEvent): CronEvent {
  return { ...event };
}

export class MemoryCronStorage {
  readonly entries = new Map<string, string>();
  load(key: string): string | null {
    return this.entries.get(key) ?? null;
  }
  save(key: string, raw: string): void {
    this.entries.set(key, raw);
  }
}

export function createMemoryCronPersistence(
  options: { storage?: MemoryCronStorage; key?: string } = {},
): CronPersistence & { storage: MemoryCronStorage } {
  const storage = options.storage ?? new MemoryCronStorage();
  const key = options.key ?? "cron";
  return {
    kind: "memory",
    durable: false,
    storage,
    async load() {
      return parseCronDocument(storage.load(key));
    },
    async save(document) {
      storage.save(key, serializeCronDocument(document));
    },
  };
}

export interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface LocalStorageCronPersistence extends CronPersistence {
  readonly lastError: Error | null;
}

/**
 * localStorage + memory shim, mirroring `createLocalStorageTaskPersistence`.
 * Writes fall back to memory (durable=false) when Web Storage is unavailable.
 */
export function createLocalStorageCronPersistence(
  key = "oa.cron.v1",
  options: { storage?: WebStorageLike | null; now?: () => number } = {},
): LocalStorageCronPersistence {
  const now = options.now ?? (() => Date.now());
  const resolveStorage = (): WebStorageLike | null => {
    if (options.storage !== undefined) return options.storage;
    try {
      return (globalThis as { localStorage?: WebStorageLike }).localStorage ?? null;
    } catch {
      return null;
    }
  };
  const storage = resolveStorage();
  let memory: string | null = null;
  let durable = false;
  let lastError: Error | null = null;

  if (storage) {
    try {
      memory = storage.getItem(key);
      durable = true;
    } catch (error) {
      lastError = toError(error);
    }
  }

  return {
    kind: "local-storage",
    get durable() {
      return durable;
    },
    get lastError() {
      return lastError;
    },
    async load() {
      if (storage) {
        try {
          const value = storage.getItem(key);
          if (value !== null) memory = value;
          durable = true;
        } catch (error) {
          lastError = toError(error);
          durable = false;
        }
      }
      return parseCronDocument(memory);
    },
    async save(document) {
      memory = serializeCronDocument({ ...document, updatedAt: now() });
      if (!storage) {
        durable = false;
        return;
      }
      try {
        storage.setItem(key, memory);
        durable = true;
        lastError = null;
      } catch (error) {
        durable = false;
        lastError = toError(error);
      }
    },
  };
}

/** Minimal VFS surface (satisfied by the B-group `Vfs`/OPFS adapters). */
export interface CronStoreVfs {
  read(path: string): Promise<string>;
  write(path: string, data: string, opts?: { createParents?: boolean }): Promise<void>;
  mkdir?(path: string, opts?: { recursive?: boolean }): Promise<void>;
}

export function cronSchedulesPath(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]+/g, "_") || "default";
  return `/workspace/sessions/${safe}/cron.json`;
}

/** OPFS/VFS persistence; mirrors the session backup so plans move with it. */
export function createVfsCronPersistence(
  vfs: CronStoreVfs,
  path: string = cronSchedulesPath("default"),
): CronPersistence {
  return {
    kind: "vfs",
    durable: true,
    async load() {
      try {
        return parseCronDocument(await vfs.read(path));
      } catch {
        return emptyDocument(Date.now());
      }
    },
    async save(document) {
      const slash = path.lastIndexOf("/");
      if (slash > 0 && vfs.mkdir) await vfs.mkdir(path.slice(0, slash), { recursive: true });
      await vfs.write(path, serializeCronDocument(document), { createParents: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Task / queue sinks (structural; satisfied by B-group TaskStore + A-group agent)
// ---------------------------------------------------------------------------

export interface CronTaskSink {
  create(input: {
    title: string;
    goal?: string;
    acceptance?: string[];
  }): Promise<{ id: string }>;
}

export interface CronQueueSink {
  /**
   * Enqueue a follow-up prompt. An `AgentQueues<string>` or the wrapper's
   * `agent.followUp(message)` both satisfy this.
   */
  followUp(message: string, id?: string): unknown;
}

export interface EvaluateDueOptions {
  /** `wake` = one catch-up per plan after reopening; `tick` = in-tab fire. */
  mode: "wake" | "tick";
  queues: CronQueueSink;
  tasks: CronTaskSink;
  sessionId?: string;
}

export interface EvaluationResult {
  now: number;
  checked: number;
  due: number;
  ran: Array<{ scheduleId: string; taskId: string | null; scheduledFor: number; kind: CronEventKind }>;
  missed: number;
  events: CronEvent[];
  messages: string[];
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface CronWriterLease {
  readonly acquired: boolean;
}

export interface CronStoreOptions {
  persistence: CronPersistence;
  lease?: CronWriterLease | null;
  now?: () => number;
  idFactory?: (now: number) => string;
  eventSink?: CronEventSink;
}

export class CronStoreReadOnlyError extends Error {
  readonly code = "EROFS";
  constructor() {
    super("cron store is read-only: another tab holds the writer lease");
    this.name = "CronStoreReadOnlyError";
  }
}

export class CronStore {
  private readonly persistence: CronPersistence;
  private readonly now: () => number;
  private readonly idFactory: (now: number) => string;
  private readonly readOnly: boolean;
  private readonly eventSink?: CronEventSink;
  private readonly listeners = new Set<() => void>();
  private scheduleState: CronSchedule[] = [];
  private eventState: CronEvent[] = [];
  private scheduleSnapshot: readonly CronSchedule[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private loaded = false;

  constructor(options: CronStoreOptions) {
    this.persistence = options.persistence;
    this.now = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? ((now) => newScheduleId(now));
    this.readOnly = options.lease ? options.lease.acquired === false : false;
    this.eventSink = options.eventSink;
  }

  static async open(options: CronStoreOptions): Promise<CronStore> {
    const store = new CronStore(options);
    await store.load();
    return store;
  }

  async load(): Promise<void> {
    const document = await this.persistence.load();
    this.scheduleState = document.schedules.map(normalizeSchedule).filter(isSchedule);
    this.eventState = document.events.slice(-MAX_PERSISTED_EVENTS).map(cloneEvent);
    this.loaded = true;
    this.refreshSnapshot();
    this.emit();
  }

  get isReadOnly(): boolean {
    return this.readOnly;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  readonly snapshot = (): readonly CronSchedule[] => this.scheduleSnapshot;

  readonly snapshotEvents = (): readonly CronEvent[] => this.eventState;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get(id: string): CronSchedule | undefined {
    const found = this.scheduleState.find((item) => item.id === id);
    return found ? cloneSchedule(found) : undefined;
  }

  list(): CronSchedule[] {
    return this.scheduleState.map(cloneSchedule);
  }

  listEvents(scheduleId?: string): CronEvent[] {
    return this.eventState
      .filter((event) => !scheduleId || event.scheduleId === scheduleId)
      .map(cloneEvent);
  }

  nextRunAt(schedule: CronSchedule, from: number = this.now()): number | null {
    if (!schedule.enabled) return null;
    return nextOccurrence(parseCron(schedule.cron), Math.max(from, schedule.watermarkAt));
  }

  async create(input: CreateScheduleInput): Promise<CronSchedule> {
    if (input && typeof input === "object" && "runsWhileClosed" in input) {
      throw new CronValidationError(
        "runsWhileClosed is fixed to false: page closed = no run; use an OS cron for unattended work",
      );
    }
    const cron = typeof input.cron === "string" ? input.cron.trim() : "";
    const brief = typeof input.brief === "string" ? input.brief.trim() : "";
    if (!brief) throw new CronValidationError("brief must not be empty");
    const parsed = parseCron(cron);
    const now = this.now();
    const title = (input.title ?? "").trim() || brief.slice(0, 60);
    const schedule: CronSchedule = {
      id: this.idFactory(now),
      title,
      cron: parsed.expression,
      brief,
      runsWhileClosed: false,
      enabled: input.enabled !== false,
      createdAt: now,
      updatedAt: now,
      watermarkAt: now,
      lastRunAt: null,
      missedRuns: 0,
      lastStatus: "scheduled",
      lastTaskId: null,
    };
    const event = this.makeEvent(schedule.id, "scheduled", now, {
      scheduledFor: now,
      detail: "schedule created (runs only while the tab is open)",
    });
    await this.mutate((draft) => {
      draft.schedules.push(cloneSchedule(schedule));
      appendEvent(draft.events, event);
    });
    await this.emitEvents([event]);
    return cloneSchedule(schedule);
  }

  async remove(id: string): Promise<void> {
    await this.mutate((draft) => {
      const index = draft.schedules.findIndex((item) => item.id === id);
      if (index === -1) throw new CronValidationError(`schedule not found: ${id}`);
      draft.schedules.splice(index, 1);
    });
  }

  async setEnabled(id: string, enabled: boolean): Promise<CronSchedule> {
    return this.mutate((draft) => {
      const schedule = draft.schedules.find((item) => item.id === id);
      if (!schedule) throw new CronValidationError(`schedule not found: ${id}`);
      schedule.enabled = enabled;
      schedule.updatedAt = this.now();
      if (enabled) {
        // Re-enabling never backfills: start the watermark at "now".
        schedule.watermarkAt = Math.max(schedule.watermarkAt, this.now());
      }
      return cloneSchedule(schedule);
    });
  }

  /**
   * Evaluate every enabled plan once. At most ONE run is emitted per plan; all
   * other occurrences in the window become `missed` events.
   */
  async evaluateDue(now: number, options: EvaluateDueOptions): Promise<EvaluationResult> {
    const events: CronEvent[] = [];
    const ran: EvaluationResult["ran"] = [];
    const messages: string[] = [];
    let missedTotal = 0;
    let dueCount = 0;

    await this.mutate(async (draft) => {
      for (const schedule of draft.schedules) {
        if (!schedule.enabled) continue;
        const parsed = parseCron(schedule.cron);
        const from = Math.max(schedule.watermarkAt, schedule.createdAt);
        if (now <= from) continue;
        const window = occurrencesBetween(parsed, from, now, MAX_OCCURRENCES);
        if (window.runs.length === 0) continue;

        dueCount++;
        const scheduledFor = window.runs[window.runs.length - 1];
        const missed = window.runs.slice(0, -1);
        const kind: CronEventKind = options.mode === "wake" ? "catch-up" : "ran";
        const message = formatFollowUpMessage(schedule, scheduledFor, missed.length, options.mode);
        messages.push(message);

        let taskId: string | null = null;
        let taskError: string | null = null;
        try {
          const task = await options.tasks.create({
            title: `Cron: ${schedule.title}`.slice(0, 120),
            goal:
              `${schedule.brief}\n\nSchedule ${schedule.cron} (UTC), occurrence ` +
              `${new Date(scheduledFor).toISOString()}. Runs only while the tab is open; ` +
              "this run is issued once and is not replayed if the tab closes.",
            acceptance: ["Complete the scheduled brief exactly once", "Report the outcome in this session"],
          });
          taskId = task.id;
        } catch (error) {
          taskId = null;
          taskError = toError(error).message;
        }

        try {
          options.queues.followUp(message, `cron:${schedule.id}:${scheduledFor}`);
        } catch (error) {
          // The watermark still advances: a permanently failing queue must not
          // produce an unbounded catch-up loop on every wake.
          taskError = `${taskError ? `${taskError}; ` : ""}queue error: ${toError(error).message}`;
        }

        for (const occurrence of missed) {
          events.push(
            this.makeEvent(schedule.id, "missed", now, {
              scheduledFor: occurrence,
              detail:
                options.mode === "wake"
                  ? "tab was closed at this occurrence; not replayed (page closed = no run)"
                  : "ticker did not fire at this occurrence; not replayed",
            }),
          );
        }
        events.push(
          this.makeEvent(schedule.id, kind, now, {
            scheduledFor,
            taskId,
            detail:
              (options.mode === "wake"
                ? `one catch-up run after reopen${window.truncated ? " (window truncated at cap)" : ""}`
                : "in-tab ticker run (page was open)") + (taskError ? `; ${taskError}` : ""),
          }),
        );

        schedule.watermarkAt = scheduledFor;
        schedule.lastRunAt = now;
        schedule.updatedAt = now;
        schedule.missedRuns += missed.length;
        schedule.lastStatus = options.mode === "wake" ? "catch-up-running" : "ran";
        schedule.lastTaskId = taskId;
        missedTotal += missed.length;
        ran.push({ scheduleId: schedule.id, taskId, scheduledFor, kind });
      }
    });

    if (events.length) await this.emitEvents(events);
    return {
      now,
      checked: this.scheduleState.length,
      due: dueCount,
      ran,
      missed: missedTotal,
      events,
      messages,
    };
  }

  /** Mark a queued catch-up as finished (called after the agent run settles). */
  async settleRun(id: string): Promise<CronSchedule> {
    return this.mutate((draft) => {
      const schedule = draft.schedules.find((item) => item.id === id);
      if (!schedule) throw new CronValidationError(`schedule not found: ${id}`);
      if (schedule.lastStatus === "catch-up-running") schedule.lastStatus = "ran";
      schedule.updatedAt = this.now();
      return cloneSchedule(schedule);
    });
  }

  async flush(): Promise<void> {
    await this.queue;
  }

  private makeEvent(
    scheduleId: string,
    kind: CronEventKind,
    at: number,
    extra: { scheduledFor?: number; taskId?: string | null; detail?: string } = {},
  ): CronEvent {
    return {
      id: `evt-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      scheduleId,
      kind,
      at,
      ...(extra.scheduledFor !== undefined ? { scheduledFor: extra.scheduledFor } : {}),
      taskId: extra.taskId ?? null,
      ...(extra.detail ? { detail: extra.detail } : {}),
    };
  }

  private async emitEvents(events: readonly CronEvent[]): Promise<void> {
    if (!this.eventSink || events.length === 0) return;
    try {
      await this.eventSink(events);
    } catch {
      // A log sink must never roll back schedule state.
    }
  }

  private mutate<T>(fn: (draft: CronDocument) => T | Promise<T>): Promise<T> {
    if (this.readOnly) return Promise.reject(new CronStoreReadOnlyError());
    const run = this.queue.then(async () => {
      const draft: CronDocument = {
        version: DOC_VERSION,
        updatedAt: this.now(),
        schedules: this.scheduleState.map(cloneSchedule),
        events: this.eventState.map(cloneEvent),
      };
      const result = await fn(draft);
      draft.updatedAt = this.now();
      await this.persistence.save(draft);
      this.scheduleState = draft.schedules.map(cloneSchedule);
      this.eventState = draft.events.slice(-MAX_PERSISTED_EVENTS);
      this.refreshSnapshot();
      this.emit();
      return result;
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private refreshSnapshot(): void {
    this.scheduleSnapshot = Object.freeze(this.scheduleState.map((item) => Object.freeze(cloneSchedule(item))));
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // UI listeners must not break persistence.
      }
    }
  }
}

function isSchedule(value: CronSchedule | null): value is CronSchedule {
  return value !== null;
}

function appendEvent(events: CronEvent[], event: CronEvent): void {
  events.push(event);
  if (events.length > MAX_PERSISTED_EVENTS) events.splice(0, events.length - MAX_PERSISTED_EVENTS);
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// ---------------------------------------------------------------------------
// Presentation helpers (shared by the panel + tests)
// ---------------------------------------------------------------------------

export interface ScheduleView {
  schedule: CronSchedule;
  status: "scheduled" | "ran" | "missed (tab closed)" | "catch-up running";
  missedText: string;
  nextRunAt: number | null;
  nextRunLabel: string;
  honestyLabel: string;
}

export function describeSchedule(schedule: CronSchedule, now: number = Date.now()): ScheduleView {
  const status: ScheduleView["status"] =
    schedule.lastStatus === "catch-up-running"
      ? "catch-up running"
      : schedule.lastStatus === "missed"
        ? "missed (tab closed)"
        : schedule.lastStatus === "ran"
          ? "ran"
          : "scheduled";
  return {
    schedule: cloneSchedule(schedule),
    status,
    missedText: schedule.missedRuns
      ? `missed ${schedule.missedRuns} run${schedule.missedRuns === 1 ? "" : "s"} while closed`
      : "",
    nextRunAt: schedule.enabled ? nextOccurrence(parseCron(schedule.cron), Math.max(now, schedule.watermarkAt)) : null,
    nextRunLabel: "next run — only while this tab is open",
    honestyLabel: "runsWhileClosed: false — page closed = no run",
  };
}

export function formatFollowUpMessage(
  schedule: Pick<CronSchedule, "title" | "cron" | "brief">,
  scheduledFor: number,
  missedCount: number,
  mode: "wake" | "tick",
): string {
  const iso = new Date(scheduledFor).toISOString();
  const lead =
    mode === "wake"
      ? `[cron catch-up] Schedule "${schedule.title}" (${schedule.cron}) was due at ${iso} while the tab was closed. The page was not running; this catch-up runs exactly once.`
      : `[cron] Schedule "${schedule.title}" (${schedule.cron}) is due at ${iso} in this open tab. Run the brief exactly once.`;
  const missed =
    missedCount > 0
      ? ` ${missedCount} other overdue run${missedCount === 1 ? " was" : "s were"} marked missed (tab closed) and will not be replayed.`
      : "";
  return `${lead}${missed}\n\nBrief:\n${schedule.brief}`;
}

// ---------------------------------------------------------------------------
// Optional Worker log relay (best-effort; the Worker only stores rows)
// ---------------------------------------------------------------------------

export async function postCronEvents(
  endpoint: string,
  events: readonly CronEvent[],
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  // `scheduled` is written by the Worker when the plan is upserted; relaying it
  // again would double-count plan creation in D1.
  const relay = events.filter((event) => event.kind !== "scheduled");
  if (relay.length === 0) return true;
  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        events: relay.map((event) => ({
          scheduleId: event.scheduleId,
          kind: event.kind,
          scheduledFor: event.scheduledFor ?? null,
          recordedAt: event.at,
          taskId: event.taskId ?? null,
          detail: event.detail ?? null,
        })),
      }),
    });
    return response.ok;
  } catch {
    return false;
  }
}