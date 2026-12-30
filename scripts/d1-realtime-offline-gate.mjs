// newapi · D1 realtime prep · offline gate runner.
//
// Runs the suites that can prove the M7 DB/provider facets without a network
// upstream, a Cloudflare account or a real key. Localhost OAuth mock traffic is
// allowed; nothing here reads UPSTREAM_API_KEY or any other credential.
//
//   node scripts/d1-realtime-offline-gate.mjs
//   node scripts/d1-realtime-offline-gate.mjs --json
//   node scripts/d1-realtime-offline-gate.mjs --out /tmp/gate.json

import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const jsonOnly = args.has('--json');
const outIndex = process.argv.indexOf('--out');
const outPath = outIndex !== -1 ? process.argv[outIndex + 1] : '';

const SUITES = [
  {
    id: 'D1-rowlevel',
    file: 'tests/test_d1_rowlevel_contract.mjs',
    facet: 'authz_proof_nonces single use, conditional DELETE meta.changes, enabled JOIN, audit row',
  },
  {
    id: 'OAuth-wire',
    file: 'tests/test_oauth_provider_contract.mjs',
    facet: 'authorize state -> token -> userinfo -> bind/login against a loopback provider',
  },
  {
    id: 'Realtime-wire',
    file: 'tests/test_realtime_upstream_contract.mjs',
    facet: 'realtime dial URL/headers, event mapping, usage billing, close/error contract',
  },
  {
    id: 'Realtime-existing',
    file: 'tests/test_realtime_ws_gap009.mjs',
    facet: 'GAP-009 regression suite (23 cases) on the same relay',
  },
  {
    id: 'Realtime-impl',
    file: 'tests/test_d1_realtime_impl.mjs',
    facet: 'D1 impl parity: exclusive auth shapes, Azure api-version/api-key, model mapping, local fallback billing, handshake rate limit',
  },
  {
    id: 'OAuth-existing',
    file: 'tests/test_gap033_oauth_subset.mjs',
    facet: 'GAP-033 bind/unbind state machine and proof usage through the Worker',
  },
  {
    id: 'Proof-existing',
    file: 'tests/test_passkey_flow.mjs',
    facet: 'session-bound proof store replay/expiry/binding regression',
  },
];

const results = SUITES.map((suite) => {
  const started = Date.now();
  const proc = spawnSync(process.execPath, [join(root, suite.file)], {
    cwd: root,
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  });
  const ms = Date.now() - started;
  const stdout = String(proc.stdout || '');
  const stderr = String(proc.stderr || '');
  const tail = (stdout.trim().split('\n').pop() || stderr.trim().split('\n').pop() || '').slice(0, 200);
  return {
    id: suite.id,
    file: suite.file,
    facet: suite.facet,
    rc: proc.status,
    ok: proc.status === 0,
    ms,
    tail,
    error: proc.error ? String(proc.error.message || proc.error) : '',
  };
});

const failed = results.filter((r) => !r.ok);
const payload = {
  schema: 'newapi.d1-realtime.offline-gate.v1',
  generated_at: new Date().toISOString(),
  base_branch: 'migration/colab-20261126',
  note: 'Offline only: local SQLite D1 adapter + loopback OAuth mock + injected realtime upstream. No real key, no production D1.',
  suites: results,
  passed: results.length - failed.length,
  failed: failed.length,
  verdict: failed.length ? 'FAIL' : 'PASS',
};

if (outPath) writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
if (jsonOnly) {
  console.log(JSON.stringify(payload, null, 2));
} else {
  console.log('D1 realtime offline gate');
  for (const r of results) {
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.id.padEnd(20)} ${String(r.rc).padStart(3)}  ${String(r.ms).padStart(5)}ms  ${r.tail}`);
    if (!r.ok) {
      console.log(`       ${r.file}`);
      if (r.error) console.log(`       ${r.error}`);
    }
  }
  console.log(`\n${payload.passed}/${results.length} suites passed — offline verdict ${payload.verdict}`);
  console.log('Live-only remainder: reports/d1-realtime-true-key-checklist.json');
}

if (payload.failed) process.exitCode = 1;
