/**
 * Steering and follow-up queues (Pi agent-core semantics).
 *
 * Pi's `Agent` keeps two independent queues:
 *   - steering: injected after the current assistant turn's tools finish,
 *     before the next assistant response.
 *   - follow-up: only run after the agent would otherwise stop.
 * Both default to `"one-at-a-time"`; `"all"` drains every queued message at
 * that point.
 *
 * This class also owns the active run's AbortController so `abort()` and
 * `waitForIdle()` work even though the agent loop itself lives in agent.ts.
 */

export type QueueMode = "one-at-a-time" | "all";
export type QueueKind = "steering" | "follow-up";

export interface QueuedMessage<TMessage = unknown> {
  id: string;
  kind: QueueKind;
  message: TMessage;
  enqueuedAt: number;
}

export interface QueueSnapshot<TMessage = unknown> {
  steering: QueuedMessage<TMessage>[];
  followUps: QueuedMessage<TMessage>[];
  isRunning: boolean;
}

export interface AgentQueuesOptions {
  steeringMode?: QueueMode;
  followUpMode?: QueueMode;
  /** Injectable for deterministic tests/imports. */
  idFactory?: () => string;
}

export type QueueListener<TMessage = unknown> = (snapshot: QueueSnapshot<TMessage>) => void;

interface ActiveRun {
  controller: AbortController;
  promise: Promise<void>;
  resolve: () => void;
}

function defaultId(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

class PendingQueue<TMessage> {
  private items: QueuedMessage<TMessage>[] = [];
  mode: QueueMode;

  constructor(mode: QueueMode) {
    this.mode = mode;
  }

  enqueue(item: QueuedMessage<TMessage>): void {
    this.items.push(item);
  }

  hasItems(): boolean {
    return this.items.length > 0;
  }

  size(): number {
    return this.items.length;
  }

  list(): QueuedMessage<TMessage>[] {
    return this.items.slice();
  }

  /** Preview without consuming. */
  peek(): QueuedMessage<TMessage>[] {
    if (this.mode === "all") return this.items.slice();
    return this.items.length > 0 ? [this.items[0]] : [];
  }

  /** Consume according to the queue mode. */
  drain(): QueuedMessage<TMessage>[] {
    const drained = this.peek();
    if (drained.length > 0) this.items = this.items.slice(drained.length);
    return drained;
  }

  remove(id: string): boolean {
    const index = this.items.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this.items.splice(index, 1);
    return true;
  }

  update(id: string, message: TMessage): boolean {
    const item = this.items.find((candidate) => candidate.id === id);
    if (!item) return false;
    item.message = message;
    return true;
  }

  clear(): void {
    this.items = [];
  }
}

export class AgentQueues<TMessage = unknown> {
  private readonly steering: PendingQueue<TMessage>;
  private readonly followUps: PendingQueue<TMessage>;
  private readonly listeners = new Set<QueueListener<TMessage>>();
  private readonly idFactory: () => string;
  private activeRun?: ActiveRun;

  constructor(options: AgentQueuesOptions = {}) {
    this.steering = new PendingQueue<TMessage>(options.steeringMode ?? "one-at-a-time");
    this.followUps = new PendingQueue<TMessage>(options.followUpMode ?? "one-at-a-time");
    this.idFactory = options.idFactory ?? defaultId;
  }

  get steeringMode(): QueueMode {
    return this.steering.mode;
  }

  set steeringMode(mode: QueueMode) {
    this.steering.mode = mode;
    this.notify();
  }

  get followUpMode(): QueueMode {
    return this.followUps.mode;
  }

  set followUpMode(mode: QueueMode) {
    this.followUps.mode = mode;
    this.notify();
  }

  get isRunning(): boolean {
    return this.activeRun !== undefined;
  }

  get signal(): AbortSignal | undefined {
    return this.activeRun?.controller.signal;
  }

  /** Queue a message for the next turn boundary. Returns its stable id. */
  steer(message: TMessage, id = this.idFactory()): string {
    this.steering.enqueue({ id, kind: "steering", message, enqueuedAt: Date.now() });
    this.notify();
    return id;
  }

  /** Queue a message that runs only after the agent would stop. */
  followUp(message: TMessage, id = this.idFactory()): string {
    this.followUps.enqueue({ id, kind: "follow-up", message, enqueuedAt: Date.now() });
    this.notify();
    return id;
  }

  drainSteering(): TMessage[] {
    const drained = this.steering.drain();
    if (drained.length > 0) this.notify();
    return drained.map((item) => item.message);
  }

  drainFollowUps(): TMessage[] {
    const drained = this.followUps.drain();
    if (drained.length > 0) this.notify();
    return drained.map((item) => item.message);
  }

  peekSteering(): TMessage[] {
    return this.steering.peek().map((item) => item.message);
  }

  peekFollowUps(): TMessage[] {
    return this.followUps.peek().map((item) => item.message);
  }

  /** Pi's `peekQueuedMessages`: steering wins, then follow-ups. */
  peekNext(): TMessage[] {
    const steering = this.peekSteering();
    return steering.length > 0 ? steering : this.peekFollowUps();
  }

  hasQueuedMessages(): boolean {
    return this.steering.hasItems() || this.followUps.hasItems();
  }

  queueSize(kind: QueueKind): number {
    return kind === "steering" ? this.steering.size() : this.followUps.size();
  }

  list(kind?: QueueKind): QueuedMessage<TMessage>[] {
    if (kind === "steering") return this.steering.list();
    if (kind === "follow-up") return this.followUps.list();
    return [...this.steering.list(), ...this.followUps.list()];
  }

  find(id: string): QueuedMessage<TMessage> | undefined {
    return this.list().find((item) => item.id === id);
  }

  /** Edit a queued message in place (Composer chips). */
  update(id: string, message: TMessage): boolean {
    const changed = this.steering.update(id, message) || this.followUps.update(id, message);
    if (changed) this.notify();
    return changed;
  }

  /** Cancel one queued message. */
  remove(id: string): boolean {
    const removed = this.steering.remove(id) || this.followUps.remove(id);
    if (removed) this.notify();
    return removed;
  }

  clearSteeringQueue(): void {
    this.steering.clear();
    this.notify();
  }

  clearFollowUpQueue(): void {
    this.followUps.clear();
    this.notify();
  }

  clearAllQueues(): void {
    this.steering.clear();
    this.followUps.clear();
    this.notify();
  }

  /** Restore persisted chips (IndexedDB) without duplicating ids. */
  restore(items: QueuedMessage<TMessage>[]): void {
    const existing = new Set(this.list().map((item) => item.id));
    for (const item of items) {
      if (existing.has(item.id)) continue;
      const queue = item.kind === "steering" ? this.steering : this.followUps;
      queue.enqueue({ ...item, enqueuedAt: item.enqueuedAt || Date.now() });
      existing.add(item.id);
    }
    this.notify();
  }

  snapshot(): QueueSnapshot<TMessage> {
    return {
      steering: this.steering.list(),
      followUps: this.followUps.list(),
      isRunning: this.isRunning,
    };
  }

  subscribe(listener: QueueListener<TMessage>): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // UI listeners must not break queue semantics.
      }
    }
  }

  /** Called by the agent before starting a run. */
  beginRun(): AbortController {
    if (this.activeRun) throw new Error("Agent is already processing.");
    const controller = new AbortController();
    let resolve: () => void = () => {};
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    this.activeRun = { controller, promise, resolve };
    this.notify();
    return controller;
  }

  /** Called by the agent after the run and its listeners settle. */
  endRun(): void {
    const run = this.activeRun;
    this.activeRun = undefined;
    run?.resolve();
    this.notify();
  }

  /** Abort the active run. Queued messages are retained, matching Pi. */
  abort(): void {
    this.activeRun?.controller.abort();
  }

  /** Resolves after the current run (and its listeners) finish. */
  waitForIdle(): Promise<void> {
    return this.activeRun?.promise ?? Promise.resolve();
  }
}