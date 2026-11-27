/**
 * Page-open wake + in-tab ticker (Wave 2 P10).
 *
 * HONESTY CONTRACT — page closed = no run:
 *   `wake()` is called when the app opens. It looks at overdue occurrences,
 *   issues at most ONE catch-up follow-up per enabled plan, and records every
 *   other occurrence as `missed` ("missed N runs while closed").
 *   The 60s ticker only exists while this tab is open. It is a plain
 *   `setInterval` in the page — not a Worker trigger, not an alarm, not
 *   Periodic Background Sync. Closing the tab stops it immediately.
 *
 * Catch-up runs go through the A-group follow-up queue and create a B-group
 * Task before the prompt is queued, so the run is visible in the task ledger.
 */

import type {
  CronEvent,
  CronEventKind,
  CronQueueSink,
  CronStore,
  CronTaskSink,
  EvaluationResult,
} from "./schedules.ts";

export interface CronWakeDeps {
  /** A-group follow-up queue (`AgentQueues<string>` or `agent.followUp`). */
  queues: CronQueueSink;
  /** B-group task ledger (`TaskStore`). */
  tasks: CronTaskSink;
  /** Links created tasks to the current session. */
  sessionId?: string;
}

export interface WakeReport extends EvaluationResult {
  mode: "wake" | "tick";
}

/**
 * Evaluate overdue plans once, after the app (re)opens. One catch-up max per
 * plan; the rest are visible as missed runs.
 */
export async function wake(
  store: CronStore,
  deps: CronWakeDeps,
  options: { now?: number } = {},
): Promise<WakeReport> {
  const now = options.now ?? Date.now();
  const result = await store.evaluateDue(now, {
    mode: "wake",
    queues: deps.queues,
    tasks: deps.tasks,
    sessionId: deps.sessionId,
  });
  return { ...result, mode: "wake" };
}

export interface CronTickerOptions {
  /** Default 60_000 ms; clamped to [1000, 3_600_000]. */
  intervalMs?: number;
  now?: () => number;
  setIntervalImpl?: (handler: () => void, ms: number) => unknown;
  clearIntervalImpl?: (handle: unknown) => void;
  onError?: (error: unknown) => void;
}

export interface CronTicker {
  /** Start the in-page poll. No-op when already running. */
  start(): void;
  /** Stop the poll; called on unmount/tab close. */
  stop(): void;
  /** One manual evaluation (tests / "check now"). */
  tick(): Promise<WakeReport>;
  readonly isRunning: boolean;
  readonly intervalMs: number;
}

/**
 * In-tab ticker. `tick()` is a no-op while a previous evaluation is still in
 * flight, so a slow agent/task write cannot double-fire a plan.
 */
export function createCronTicker(
  store: CronStore,
  deps: CronWakeDeps,
  options: CronTickerOptions = {},
): CronTicker {
  const intervalMs = clampInterval(options.intervalMs ?? 60_000);
  const now = options.now ?? (() => Date.now());
  const setIntervalImpl =
    options.setIntervalImpl ??
    ((handler: () => void, ms: number) => globalThis.setInterval(handler, ms));
  const clearIntervalImpl =
    options.clearIntervalImpl ??
    ((handle: unknown) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>));

  let handle: unknown = null;
  let running = false;
  let inFlight = false;

  const tick = async (): Promise<WakeReport> => {
    if (inFlight) return emptyReport(now(), "tick");
    inFlight = true;
    try {
      const at = now();
      const result = await store.evaluateDue(at, {
        mode: "tick",
        queues: deps.queues,
        tasks: deps.tasks,
        sessionId: deps.sessionId,
      });
      return { ...result, mode: "tick" };
    } catch (error) {
      options.onError?.(error);
      return emptyReport(now(), "tick");
    } finally {
      inFlight = false;
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      handle = setIntervalImpl(() => {
        void tick();
      }, intervalMs);
    },
    stop() {
      if (!running) return;
      running = false;
      if (handle !== null) {
        clearIntervalImpl(handle);
        handle = null;
      }
    },
    tick,
    get isRunning() {
      return running;
    },
    get intervalMs() {
      return intervalMs;
    },
  };
}

/** Events worth relaying to the Worker log (best-effort; Worker only stores). */
export function reportableEvents(events: readonly CronEvent[]): CronEvent[] {
  const kinds: readonly CronEventKind[] = ["scheduled", "ran", "missed", "catch-up"];
  return events.filter((event) => kinds.includes(event.kind));
}

function emptyReport(now: number, mode: "wake" | "tick"): WakeReport {
  return { now, checked: 0, due: 0, ran: [], missed: 0, events: [], messages: [], mode };
}

function clampInterval(value: number): number {
  if (!Number.isFinite(value)) return 60_000;
  return Math.min(3_600_000, Math.max(1000, Math.trunc(value)));
}