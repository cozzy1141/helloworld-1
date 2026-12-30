#!/usr/bin/env node
// GAP-056 · isolated D1 restore drill from a checksummed R2 backup object.
//
// Usage:
//   node scripts/restore_drill.mjs <backup.json> [--wrangler-db NAME]
//
// The default target is a brand-new SQLite file in a temporary directory with
// schema.sql applied — D1 is SQLite, so this is an isolated replica of a fresh
// local D1 database. With --wrangler-db the same INSERT stream is replayed via
// `wrangler d1 execute NAME --local --file ...` into a named local D1 database.
// In both modes the drill verifies checksum + row counts of the key tables.

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeD1 } from '../tests/fake_d1_node_sqlite.mjs';
import {
  verifyBackup, restoreSql, restoreD1Backup, verifyRestoredTables, KEY_TABLES,
} from '../src/data_backup.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
if (!file) {
  console.error('usage: node scripts/restore_drill.mjs <backup.json> [--wrangler-db NAME] [--keep]');
  process.exit(2);
}
const wranglerIndex = args.indexOf('--wrangler-db');
const wranglerDb = wranglerIndex >= 0 ? args[wranglerIndex + 1] : null;
const keep = args.includes('--keep');

const payload = JSON.parse(readFileSync(resolve(file), 'utf8'));
await verifyBackup(payload);

const dir = mkdtempSync(join(tmpdir(), 'gap056-restore-'));
try {
  let report;
  if (wranglerDb) {
    const schemaSql = readFileSync(join(ROOT, 'schema.sql'), 'utf8');
    const schemaFile = join(dir, 'schema.sql');
    const restoreFile = join(dir, 'restore.sql');
    writeFileSync(schemaFile, schemaSql);
    writeFileSync(restoreFile, restoreSql(payload));
    const wrangler = join(ROOT, 'node_modules', '.bin', 'wrangler');
    execFileSync(wrangler, ['d1', 'execute', wranglerDb, '--local', '--file', schemaFile], {
      cwd: ROOT, stdio: 'pipe',
    });
    execFileSync(wrangler, ['d1', 'execute', wranglerDb, '--local', '--file', restoreFile], {
      cwd: ROOT, stdio: 'pipe',
    });
    const counts = {};
    for (const table of KEY_TABLES.filter((t) => Array.isArray(payload.tables?.[t]))) {
      const out = execFileSync(wrangler, [
        'd1', 'execute', wranglerDb, '--local', '--json',
        '--command', `SELECT COUNT(*) AS n FROM "${table}"`,
      ], { cwd: ROOT, encoding: 'utf8' });
      const blocks = JSON.parse(out);
      const n = Number(blocks?.[0]?.results?.[0]?.n || 0);
      counts[table] = { expected: payload.tables[table].length, actual: n, ok: n === payload.tables[table].length };
    }
    report = {
      mode: 'wrangler-local', database: wranglerDb,
      ok: Object.values(counts).every((c) => c.ok), tables: counts,
    };
  } else {
    const dbFile = join(dir, 'restored.sqlite');
    const DB = createFakeD1();
    DB._exec(readFileSync(join(ROOT, 'schema.sql'), 'utf8'));
    await restoreD1Backup(DB, payload);
    const checked = await verifyRestoredTables(DB, payload);
    DB._close();
    report = { mode: 'isolated-sqlite', database: dbFile, ...checked };
  }
  const result = {
    drill: 'GAP-056 D1 -> R2 restore',
    ok: report.ok === true && report.tables && Object.keys(report.tables).length > 0,
    timestamp: payload.timestamp,
    checksum: payload.checksum,
    ...report,
  };
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
} finally {
  if (!keep) rmSync(dir, { recursive: true, force: true });
}
