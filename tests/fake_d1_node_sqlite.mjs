// newapi · iteration 022 · dependency-free in-process D1 binding.
//
// The previous auth suites needed sql.js installed under external/tools (which
// is absent on a clean checkout). Node >= 22 ships SQLite in core
// (node:sqlite), and D1 is SQLite, so this file reproduces the exact subset of
// the D1 statement API the auth modules use:
//
//   prepare(sql) -> { bind(...args), first(), all(), run() }
//   batch(statements)                     (one transaction)
//
// It is a *new* test helper: tests/auth_fake_db.mjs is left untouched.
//
// Run the suites with `node tests/test_passkey_core.mjs`.

import { DatabaseSync } from 'node:sqlite';

function normalise(args) {
  return args.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

export function createFakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = OFF');

  function runStatement(mode, sql, args) {
    const stmt = db.prepare(sql);
    try {
      const params = normalise(args);
      let result;
      if (mode === 'run') {
        const r = stmt.run(...params);
        result = { results: [], meta: { changes: Number(r.changes) || 0 } };
      } else if (mode === 'first') {
        const row = stmt.get(...params);
        result = { results: row === undefined ? [] : [row], meta: { changes: 0 } };
      } else {
        const rows = stmt.all(...params);
        result = { results: rows, meta: { changes: 0 } };
      }
      return result;
    } finally {
      try { stmt.finalize(); } catch { /* already finalized */ }
    }
  }

  function statement(sql) {
    const text = String(sql);
    const bound = (args) => ({
      async first() {
        const { results } = runStatement('first', text, args);
        return results.length ? results[0] : null;
      },
      async all() { return runStatement('all', text, args); },
      async run() { return runStatement('run', text, args); },
    });
    return {
      bind(...args) { return bound(args); },
      first() { return bound([]).first(); },
      all() { return bound([]).all(); },
      run() { return bound([]).run(); },
    };
  }

  return {
    prepare(sql) { return statement(sql); },
    async batch(stmts) {
      const out = [];
      db.exec('BEGIN');
      try {
        for (const s of stmts) {
          if (typeof s === 'string') {
            db.exec(s);
            out.push({ results: [], meta: { changes: 0 } });
            continue;
          }
          out.push(await s.run());
        }
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
      return out;
    },
    // ---- test conveniences (not part of the D1 API) ----
    _exec(sql) { db.exec(sql); },
    q(sql) {
      return {
        get: (...a) => {
          const stmt = db.prepare(sql);
          try { return stmt.get(...normalise(a)); } finally { try { stmt.finalize?.(); } catch { /* already closed */ } }
        },
        all: (...a) => {
          const stmt = db.prepare(sql);
          try { return stmt.all(...normalise(a)); } finally { try { stmt.finalize?.(); } catch { /* already closed */ } }
        },
      };
    },
    _close() { db.close(); },
  };
}
