/**
 * Every user-text persistence sink uses the shared secret boundary.
 *
 * F1's regression was not "IDB forgot to redact"; it was that several sinks
 * (localStorage session mirror, history fallback, task/cron documents) each
 * owned their own serialization and only one of them knew about secrets. These
 * tests assert on the bytes each sink actually hands to storage.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createTask } from "../src/agent/task.ts";
import { createLocalStorageTaskPersistence } from "../src/agent/taskStore.ts";
import { serializeCronDocument, type CronDocument } from "../src/cron/schedules.ts";
import {
  MemorySecretSink,
  SETTINGS_CREDENTIAL_KEY,
  configureSecretSink,
  mcpAuthHeaderSecretKey,
  resetSecretSink,
} from "../src/execution/secret-sink.ts";
import { REDACTED } from "../src/execution/secret-redaction.ts";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

function withSink(run: (providerKey: string, mcpKey: string) => void): void {
  const sink = new MemorySecretSink();
  const restore = configureSecretSink(sink);
  const providerKey = "sk-live-sink-9f8e7d6c5b4a3210";
  const mcpKey = "mcp-sink-value-9f8e7d6c5b4a3210";
  sink.put(SETTINGS_CREDENTIAL_KEY, providerKey);
  sink.put(mcpAuthHeaderSecretKey("scan_server", "X-Scan-Key"), mcpKey);
  try {
    run(providerKey, mcpKey);
  } finally {
    restore();
    resetSecretSink();
  }
}

test("task localStorage document never persists secret bytes", async () => {
  await withSinkAsync(async (providerKey, mcpKey) => {
    const storage = memoryStorage();
    const persistence = createLocalStorageTaskPersistence("oa.tasks.f1fix2", { storage, now: () => 1 });
    const task = createTask(
      {
        title: `修复 ${providerKey}`,
        goal: `调用时使用 ${mcpKey}`,
        acceptance: [`确认 ${providerKey} 不在盘上`],
      },
      { id: "t1", now: 1 },
    );
    await persistence.save([task]);

    const raw = storage.map.get("oa.tasks.f1fix2")!;
    assert.ok(raw, "task document was written");
    assert.equal(raw.includes(providerKey), false, "provider key absent from task bytes");
    assert.equal(raw.includes(mcpKey), false, "MCP value absent from task bytes");
    assert.ok(raw.includes(REDACTED), "redaction marker present");
  });
});

test("cron localStorage document never persists secret bytes", () => {
  withSink((providerKey, mcpKey) => {
    const empty = { version: 1, updatedAt: 1, schedules: [], events: [] } as const;
    const document: CronDocument = {
      ...empty,
      schedules: [
        {
          id: "c1",
          title: `定时 ${providerKey}`,
          cron: "0 9 * * *",
          brief: `每早用 ${mcpKey} 跑一次`,
          runsWhileClosed: false,
          enabled: true,
          createdAt: 1,
          updatedAt: 1,
          watermarkAt: 0,
          lastRunAt: null,
          missedRuns: 0,
          lastStatus: null,
          lastTaskId: null,
        },
      ],
      events: [{ id: "e1", scheduleId: "c1", kind: "ran", at: 1, detail: `used ${providerKey}` }],
    };
    const raw = serializeCronDocument(document);
    assert.equal(raw.includes(providerKey), false, "provider key absent from cron bytes");
    assert.equal(raw.includes(mcpKey), false, "MCP value absent from cron bytes");
    assert.ok(raw.includes(REDACTED), "redaction marker present");
  });
});

async function withSinkAsync(run: (providerKey: string, mcpKey: string) => Promise<void>): Promise<void> {
  const sink = new MemorySecretSink();
  const restore = configureSecretSink(sink);
  const providerKey = "sk-live-sink-9f8e7d6c5b4a3210";
  const mcpKey = "mcp-sink-value-9f8e7d6c5b4a3210";
  sink.put(SETTINGS_CREDENTIAL_KEY, providerKey);
  sink.put(mcpAuthHeaderSecretKey("scan_server", "X-Scan-Key"), mcpKey);
  try {
    await run(providerKey, mcpKey);
  } finally {
    restore();
    resetSecretSink();
  }
}
