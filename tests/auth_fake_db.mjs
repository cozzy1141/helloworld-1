// Test-only in-process D1 binding backed by SQLite compiled to WebAssembly
// (sql.js), installed under external/tools because the iteration constraints
// forbid dependencies in package.json.
//
// D1 is SQLite, so CREATE TABLE / UPSERT / DELETE ... RETURNING run with real
// semantics. D1's statement API is reproduced exactly: stmt.bind(...) returns a
// bound handle, first() returns the first row or null, all() returns
// { results, meta }, run() returns { meta: { changes } }, batch() runs
// statements (raw SQL strings or handles) in one transaction.

// sql.js (SQLite compiled to WebAssembly) needs no native binding and behaves
// like D1: parameters are passed to prepare() and each statement is stepped
// independently. It is installed under external/tools (NOT a package.json
// dependency, per the iteration constraints) via:
//   npm install sql.js --prefix external/tools --no-save

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';

const TOOLS = new URL('../external/tools/node_modules/sql.js', import.meta.url).pathname;
if (!existsSync(`${TOOLS}/package.json`)) {
  throw new Error('tests/auth_fake_db.mjs needs sql.js in external/tools: npm install sql.js --prefix external/tools --no-save');
}
const requireTools = createRequire(`${TOOLS}/`);
const initSqlJs = requireTools('sql.js');
const wasmDir = `${TOOLS}/dist/`;

let SQL = null;

export function createFakeD1() {
  if (!SQL) throw new Error('call initFakeD1() before createFakeD1()');
  const db = new SQL.Database();
  db.run('PRAGMA foreign_keys = OFF');

  function runInner(mode, text, args) {
    // sql.js hands the WASM exception object itself to catch handlers in some
    // builds; D1 surfaces an Error. Normalise so failures are always readable.
    try {
      return runOnce(mode, text, args);
    } catch (e) {
      throw e instanceof Error ? e : new Error(String((e && e.message) || e || 'sqlite error'));
    }
  }

  function runOnce(mode, text, args) {
    const stmt = db.prepare(text);
    try {
      if (process.env.P = '' || process.env.FAKE_TRACE) {
        let probe = '';
        try { probe = JSON.stringify(normalise(args).map((a) => (a && typeof a.then === 'function' ? 'PROMISE' : typeof a))); } catch { probe = 'unserialisable'; }
        if (probe.includes('PROMISE') || process.env.FAKE_TRACE) console.error('[bind]', text.replace(/\s+/g, ' ').slice(0, 70), probe, process.env.FAKE_TRACE ? '' : '');
      }
      normalise(args).forEach((a, i) => {
        if (a && typeof a.then === 'function') {
          console.error('[bind-promise]', i, text.replace(/\s+/g, ' ').slice(0, 60), normalise(args).map((x) => (x && typeof x.then === 'function' ? 'PROMISE' : typeof x)));
          throw Object.assign(new Error('FAKE_D1_PROMISE_ARG'), { rejected: a });
        }
        if (a && typeof a === 'object' && !(a instanceof Uint8Array)) { console.error('[bind-object]', i, Object.prototype.toString.call(a)); }
      });
      if (args.length) stmt.bind(normalise(args));
      if (mode === 'run') {
        stmt.step();
        return { results: [], meta: { changes: db.getRowsModified() } };
      }
      const rows = [];
      while (stmt.step()) rows.push({ ...stmt.getAsObject() });
      const isWrite = ['INSERT', 'UPDATE', 'DELETE', 'REPLACE'].includes((/^\s*(\w+)/.exec(text) || [, ''])[1].toUpperCase());
      const meta = { changes: isWrite ? db.getRowsModified() : 0 };
      if (mode === 'first') return { results: rows.length ? [rows[0]] : [], meta };
      return { results: rows, meta };
    } finally {
      try { stmt.free(); } catch { /* already freed */ }
    }
  }

  function statement(sql) {
    const text = String(sql);
    function bound(args) {
      const p = normalise(args);
      return {
        async first() {
          const { results } = runInner('first', text, p);
          return results.length ? results[0] : null;
        },
        async all() { return runInner('all', text, p); },
        async run() { return runInner('run', text, p); },
      };
    }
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
      db.run('BEGIN');
      try {
        for (const s of stmts) {
          if (typeof s === 'string') { db.run(s); out.push({ results: [], meta: {} }); continue; }
          if (process.env.FAKE_TRACE) console.error('[batch]', typeof s, s && Object.keys(s));
          out.push(await s.run());
        }
        db.run('COMMIT');
      } catch (e) {
        db.run('ROLLBACK');
        throw e;
      }
      return out;
    },
    _db: {
      exec(sql) { db.run(sql); },
      prepare(sql) {
        const st = db.prepare(sql);
        return { all: (...a) => { if (a.length) st.bind(normalise(a)); const r = []; while (st.step()) r.push({ ...st.getAsObject() }); st.free(); return r; } };
      },
    },
    _exec(sql) { db.run(sql); },
    q(sql) {
      const st = db.prepare(sql);
      return {
        get: (...a) => { if (a.length) st.bind(normalise(a)); const ok = st.step(); const r = ok ? { ...st.getAsObject() } : undefined; st.free(); return r; },
        all: (...a) => { if (a.length) st.bind(normalise(a)); const r = []; while (st.step()) r.push({ ...st.getAsObject() }); st.free(); return r; },
      };
    },
    all(sql, ...a) { return this.q(sql).all(...a); },
    _export() { return db.export(); },
  };
}

export async function initFakeD1() {
  if (!SQL) SQL = await initSqlJs({ locateFile: (f) => wasmDir + f });
  return createFakeD1;
}

// Test suites call `const createFakeD1 = await initFakeD1()` at the top.
export { initFakeD1 as ready };

// sql.js binds null/number/string/Uint8Array; normalise defensively.
function normalise(args) {
  return args.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}
