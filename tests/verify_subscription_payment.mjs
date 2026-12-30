#!/usr/bin/env node
// End-to-end verification of iteration E (GAP-013 / GAP-014 — subscription,
// online top-up through Epay / Stripe / Creem / Waffo / Waffo Pancake) without
// touching the shared dev server on :8787.
//
//   node tests/verify_subscription_payment.mjs                 # full: suite + python backtest
//   SKIP_FULL_BACKTEST=1 node tests/verify_subscription_payment.mjs
//   node tests/verify_subscription_payment.mjs --server        # keep the server running
//   node tests/verify_subscription_payment.mjs --debug         # replay channel/webhook requests
//
// RUN IT DIRECTLY. Never wrap it in `timeout` / `setsid`: the whole run is
// bounded in-process (VERIFY_RUN_TIMEOUT_MS, default 25 min > suite 15 min +
// backtest) and every process it starts lives in its own process group, which
// the script kills as a group. An outer timeout (BusyBox `timeout` in this
// container signals only this node process) would truncate that cleanup and
// leave a whole wrangler/workerd/esbuild tree behind — that is exactly the leak
// this script was rewritten to stop.
//
// How it works (everything outside /tmp/ie-verify and .wrangler/verify-* is
// untouched; every per-run file is named with RUN_ID = <pid>-<Date.now()> so
// two concurrent sessions never share a config, D1 dir, log or seed file):
//   * starts a fake payment-provider HTTP API on a free port;
//   * freezes src/billing + the suite into /tmp/ie-verify/snapshot-<RUN_ID>
//     and generates wrangler.verify-<RUN_ID>.json — the entry is
//     src/billing/verify/worker.js, a NEW file that mounts src/billing/index.js
//     in front of the unchanged src/index.js — with a throw-away local D1/KV
//     state dir (d1-<RUN_ID>);
//   * starts `./node_modules/.bin/wrangler dev` (node, executed directly, no
//     `sh -c` wrapper) detached into its own process group on a free port
//     (never :8787) and waits until the Worker answers;
//   * applies schema.sql + the seed users to that D1 through the D1 CLI;
//   * runs tests/test_subscription_payment.mjs (BASE=…) against it;
//   * unless SKIP_FULL_BACKTEST=1, runs `python3 tests/backtest.py --mode local
//     --no-reseed --base <verifier>` and restores reports/backtest-local.*
//     afterwards (other sessions own those files).
//
// Lifecycle:
//   * one idempotent shutdown(code) serves finally, SIGINT/SIGTERM and the
//     deadline: SIGTERM the wrangler group → wait → SIGKILL the group → wait →
//     verify the group is gone → close the provider (its listener is a handle
//     of its own: awaited, not fire-and-forget) and log streams → delete
//     the run's temp dirs (only when the group is confirmed dead) → set
//     process.exitCode and let node exit naturally (a 10 s watchdog forces the
//     exit if some handle was missed; that is reported as a WARN, not folded
//     into the exit code);
//   * a second signal exits immediately (1).
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, readFileSync, existsSync, mkdirSync, writeFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomBytes } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(os.tmpdir(), 'ie-verify');
// RUN_ID must exist before snapshotSources() is called: L322-style parameter
// evaluation happens before snapshotSources() runs.
const RUN_ID = process.pid + '-' + Date.now();
const RUN_DEADLINE_MS = Number(process.env.VERIFY_RUN_TIMEOUT_MS) || 25 * 60 * 1000;
const EXIT_WATCHDOG_MS = 10 * 1000;
const TERM_WAIT_MS = 5000;
const KILL_WAIT_MS = 5000;
const ADMIN_PW = process.env.ADMIN_PASSWORD || 'AdminPass123!';
mkdirSync(TMP, { recursive: true });

const log = (msg) => console.log('[verify] ' + msg);
const warn = (msg) => console.log('[verify] WARN ' + msg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

const runFiles = (runId) => ({
  configFile: path.join(TMP, 'wrangler.verify-' + runId + '.json'),
  devLog: path.join(TMP, 'wrangler-dev-' + runId + '.log'),
  persist: path.join(TMP, 'd1-' + runId),
  seedFile: path.join(TMP, 'seed-' + runId + '.sql'),
  snapshot: path.join(TMP, 'snapshot-' + runId),
  suiteLog: path.join(TMP, 'suite-' + runId + '.log'),
});

// ---- process-group helpers (the wrangler dev tree runs in its own group) ----
function killGroup(pgid, sig) {
  if (!pgid) return true;
  try { process.kill(-pgid, sig); return true; } catch (e) { return e.code === 'ESRCH'; }
}

function groupAlive(pgid) {
  if (!pgid) return false;
  try { process.kill(-pgid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

// Members of a group by /proc scan (ps may be a busybox build; /proc is exact).
function groupMembers(pgid) {
  const out = [];
  let pids = [];
  try { pids = readdirSync('/proc').filter((d) => /^\d+$/.test(d)); } catch { return out; }
  for (const pid of pids) {
    try {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      const pgrp = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
      if (pgrp !== pgid) continue;
      const argv = cmdline(pid).split('\0').filter(Boolean);
      if (argv.length) out.push(pid + ' ' + argv.join(' ').slice(0, 200));
    } catch { /* raced with exit */ }
  }
  return out;
}

// /proc/<pid>/cmdline can be empty for an instant right after the process
// appears (the kernel exposes the file before it fills argv), and the suite
// forks `wrangler d1 execute` in that window. Always a string, retried once.
function cmdline(pid) {
  for (let i = 0; ; i++) {
    try {
      const s = readFileSync('/proc/' + pid + '/cmdline', 'utf8');
      if (typeof s === 'string' && s.length) return s;
    } catch { /* raced with exit */ return ''; }
    if (i >= 2) return '';
    execFileSync('sleep', ['0.01']); // sync scan: a 10 ms pause, then look again
  }
}

// A group is dead when kill(-pgid, 0) says ESRCH, or when the only thing that
// still answers is the leader as an unreaped ZOMBIE (it has exited, holds no
// files or ports, and cannot be collected by us while another process waits for
// it — e.g. a concurrent run's shell). A zombie can never have children.
function groupMemberDeath(child, pgid, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const leaderExited = child && (child.exitCode !== null || child.signalCode !== null);
      const exited = !child || leaderExited;
      if (exited && (!groupAlive(pgid) || (leaderExited && groupMembers(pgid).length === 0))) return resolve({ dead: true, ms: Date.now() - started });
      if (Date.now() - started >= timeoutMs) return resolve({ dead: false, ms: Date.now() - started });
      setTimeout(tick, 100);
    };
    tick();
  });
}

async function waitForGroupDeath(pgid, timeoutMs) {
  const started = Date.now();
  while (groupAlive(pgid)) {
    if (Date.now() - started >= timeoutMs) return { dead: false, ms: Date.now() - started, survivors: groupMembers(pgid) };
    await sleep(100);
  }
  return { dead: true, ms: Date.now() - started, survivors: [] };
}

function exited(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => { child.off('exit', onExit); resolve(false); }, timeoutMs);
    const onExit = () => { clearTimeout(t); resolve(true); };
    child.once('exit', onExit);
  });
}

// The repo is shared with other sessions: freeze the billing sources for the
// duration of a run so edits landing mid-suite cannot change what is tested.
function snapshotSources(runId) {
  const dir = runFiles(runId).snapshot;
  // cpSync needs the parent of `dest` to exist (it does not mkdir parents).
  mkdirSync(path.dirname(dir), { recursive: true });
  cpSync(path.join(ROOT, 'src/billing'), path.join(dir, 'src/billing'), { recursive: true });
  // The wrapper sits at <snapshot>/src/billing/verify/, so ../../index.js is
  // <snapshot>/src/index.js and ../index.js is the billing router itself.
  const wrapper = readFileSync(path.join(ROOT, 'src/billing/verify/worker.js'), 'utf8')
    .replace("'../../index.js'", "'" + path.join(ROOT, 'src/index.js') + "'");
  mkdirSync(path.join(dir, 'tests'), { recursive: true });
  writeFileSync(path.join(dir, 'src/billing/verify/worker.js'), wrapper);
  cpSync(path.join(ROOT, 'tests/test_subscription_payment.mjs'), path.join(dir, 'tests/test_subscription_payment.mjs'));
  return dir;
}

// Child stdio are pipes, and a pipe handle keeps node alive until BOTH the
// writer (the child) is gone AND the read side is destroyed — even after
// 'exit'. So every child's pipes are detached as soon as it reports 'exit',
// otherwise a run that legitimately finishes can still hang on exit.
function releaseChildStreams(child) {
  for (const s of [child.stdout, child.stderr]) {
    try { s?.destroy(); } catch { /* already closed */ }
  }
}

async function captureAll(cmd, args, opts = {}) {
  let child;
  try {
    child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return { code: -1, out: 'spawn failed: ' + e.message };
  }
  state.helpers.add(child);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const code = await new Promise((r) => {
    let settled = false;
    const done = (c) => { if (settled) return; settled = true; state.helpers.delete(child); releaseChildStreams(child); r(c); };
    // 'error' (ENOENT/EACCES) may fire before 'exit': settle on whichever comes first.
    child.on('close', (c) => done(c));
    child.on('error', () => done(-1));
  });
  return { code, out, lastChild: child };
}

// ---- fake provider API (Stripe Checkout, Creem, Waffo, Waffo Pancake) ----
function startProviderStub(port) {
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://x');
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    let json = {};
    try { json = JSON.parse(body); } catch { /* form body */ }
    if (url.pathname === '/v1/checkout/sessions') {
      const form = new URLSearchParams(body);
      if (form.get('mode')) {
        const ref = form.get('client_reference_id') || '';
        return send(200, { id: 'cs_test_' + ref.slice(-8), url: 'https://checkout.stripe.com/c/pay/cs_test_' + ref.slice(-8) });
      }
      return send(200, { checkout_url: 'https://waffo-pancake.example/checkout/' + (json.order_merchant_external_id || ''), session_id: 'sess_verify', expires_at: 'x', token: 'tok', token_expires_at: 'x' });
    }
    if (url.pathname === '/v1/checkouts') return send(200, { id: 'chk_' + (json.request_id || ''), checkout_url: 'https://creem.example/checkout/' + (json.request_id || '') });
    if (url.pathname === '/api/v1/order/create') return send(200, { merchantOrderId: json.merchantOrderId, redirectUrl: 'https://waffo.example/pay/' + (json.merchantOrderId || '') });
    if (url.pathname === '/v1/products') return send(200, { products: [{ product_id: 'pk_prod_m', name: 'Monthly', mode: 'test' }] });
    // GAP-038 turned the operator catalog from a 501 stub into a real signed
    // GraphQL call. Give the verifier the same provider surface the console
    // uses, so the payment suite can exercise the admin route offline.
    if (url.pathname === '/v1/graphql') return send(200, { data: { stores: [{ id: 'store_verify', name: 'new-api-store', status: 'active', prodEnabled: false, onetimeProducts: [{ id: 'pk_prod_m', name: 'Monthly', status: 'active' }] }] } });
    return send(404, { error: { message: 'no route ' + url.pathname } });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

// ---- stale verifier reaping ----
// A previous interrupted run (or a `kill -9`ed verify script) can leave a
// verifier `wrangler dev` group alive. Scan /proc, keep only processes whose
// argv carries a verify config (wrangler.verify[-<run>].json) plus --config,
// never the shared :8787 / wrangler.toml server, never our own group; walk the
// PPID chain to PID 1 and only reap groups whose whole ancestry is dead (an
// orphan). A live verify script, including a `--server` instance, has a live
// parent in that chain and is kept; a <config>.keep marker is a second guard.
const OWN_CONFIG_RE = /wrangler\.verify-(\d+-\d+)\.json/;
const STALE_CONFIG_RE = /wrangler\.verify(?:-\d+-\d+)?\.json/;

function scanProcs() {
  const map = new Map();
  for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      // after "<pid> (<comm>)" the fields are "state ppid pgrp ...": the slice
      // starts with a space, so leading space is the delimiter, not the state
      const rest = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      const argv = cmdline(pid).split('\0').filter(Boolean).join(' ');
      map.set(Number(pid), { pid: Number(pid), ppid: Number(rest[1]), pgid: Number(rest[2]), state: rest[0], argv });
    } catch { /* raced with exit */ }
  }
  return map;
}

const cmdContains = (argv, needle) => argv.includes(needle + ' ') || argv.endsWith(' ' + needle) || argv.includes(needle);

async function killStaleVerifiers() {
  const procs = scanProcs();
  const self = process.pid;
  const liveVerifyScript = (pid) => {
    const p = procs.get(pid);
    return !!p && p.state !== 'Z' && /verify_subscription_payment\.mjs/.test(p.argv);
  };
  const seen = new Set();
  for (const p of procs.values()) {
    if (p.state === 'Z' || p.pid === self) continue;
    if (!STALE_CONFIG_RE.test(p.argv) || !cmdContains(p.argv, '--config')) continue;
    if (p.argv.includes('8787') || p.argv.includes('wrangler.toml')) continue;
    if (p.pgid === process.pgid || seen.has(p.pgid)) continue;
    const m = p.argv.match(OWN_CONFIG_RE);
    if (m && m[1] === RUN_ID) continue;
    if (m && existsSync(runFiles(m[1]).configFile + '.keep')) { log('keeping verify group ' + p.pgid + ' (' + m[1] + '): --server instance'); continue; }
    // Ancestry: walk to PID 1. A live verify script anywhere above means the
    // group is owned by a running session; no live parent means it is orphaned.
    let cur = p.ppid;
    let orphan = true;
    for (let hops = 0; cur > 1 && hops < 64; hops++) {
      const parent = procs.get(cur);
      if (!parent) { orphan = false; break; } // parent outside /proc: cannot judge, keep
      if (parent.state !== 'Z' && liveVerifyScript(cur)) { orphan = false; break; }
      cur = parent.ppid;
    }
    if (!orphan) continue;
    seen.add(p.pgid);
    // A zombie group leader has already exited: no need to signal it (and a
    // pending TERM would never be delivered), but do not call it a survivor.
    if (procs.get(p.pgid)?.state === 'Z') { log(`stale verifier group ${p.pgid} is a dead (zombie) leader, nothing to kill`); continue; }
    if (groupMembers(p.pgid).length === 0) { log(`stale verifier group ${p.pgid} has no members`); continue; }
    log(`killing stale verifier group ${p.pgid} (pid ${p.pid}: ${p.argv.slice(0, 160)})`);
    killGroup(p.pgid, 'SIGTERM');
    let r = await waitForGroupDeath(p.pgid, TERM_WAIT_MS);
    if (!r.dead) { killGroup(p.pgid, 'SIGKILL'); r = await waitForGroupDeath(p.pgid, KILL_WAIT_MS); }
    if (!r.dead) warn(`stale verifier group ${p.pgid} survived SIGKILL: ${r.survivors.join(' | ')}`);
  }
}

// Imports the billing modules the running Worker uses (same files) to mint the
// provider-side signatures in debug mode.
async function loadSigning(root) {
  const base = root ? path.join(root, 'src/billing') : path.join(ROOT, 'src/billing');
  const pem = await import(path.join(base, 'payment/pem.js'));
  const stripe = await import(path.join(base, 'payment/stripe.js'));
  return { pem, stripe };
}

async function debugWebhooks(server) {
  const out = [];
  let n = 0;
  const call = async (method, path, { body, headers = {}, cookie, raw, form } = {}) => {
    const h = { 'user-agent': 'verify-debug', 'cf-connecting-ip': '10.99.2.' + (++n), ...headers };
    let payload;
    if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
    else if (raw !== undefined) payload = raw;
    else if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    if (cookie) h.cookie = cookie;
    const r = await fetch(server.base + path, { method, headers: h, body: payload });
    return { status: r.status, text: await r.text(), r };
  };
  const { stripe } = await loadSigning(server.snapshot);
  const body = JSON.stringify({ id: 'evt_dbg', type: 'checkout.session.completed', data: { object: { client_reference_id: 'ref_x', status: 'complete', payment_status: 'paid' } } });
  const header = await stripe.buildStripeSignatureHeader(body, 'whsec_ie_verify');
  let r = await call('POST', '/api/stripe/webhook', { raw: body, headers: { 'content-type': 'application/json', 'stripe-signature': header } });
  out.push('stripe webhook -> ' + r.status);
  r = await call('POST', '/api/waffo-pancake/webhook/test', { raw: '{"id":"x","type":"order.completed","mode":"test","data":{}}', headers: { 'content-type': 'application/json', 'waffo-pancake-signature': 'sig' } });
  out.push('pancake webhook -> ' + r.status + ' ' + r.text);
  const login = await call('POST', '/api/user/login', { body: { username: 'admin', password: ADMIN_PW } });
  const cookie = (login.r.headers.get('set-cookie') || '').split(';')[0];
  const t1 = Date.now();
  r = await call('GET', '/api/user/topup', { cookie });
  out.push(`admin topup list -> ${r.status} in ${Date.now() - t1}ms ${r.text.slice(0, 160)}`);
  const rt = await call('GET', '/api/__runtime_info', {});
  out.push('runtime info -> ' + rt.status + ' ' + rt.text.slice(0, 400));
  return out.join('\n');
}

async function startVerifier({ snapshot, serverMode = false } = {}) {
  // The port wrangler listens on. Its retained-socket pool may collide with a
  // port this script just probed free (a fresh port, or one a sibling run has
  // bound and released): dev then exits 1 with "Address already in use" before
  // the Worker ever answers. That is a retryable start failure, so the spawn
  // below is a function of the port and runStart() re-rolls it a few times.
  let port = await freePort();
  const providerPort = await freePort();
  const provider = await startProviderStub(providerPort);
  const files = runFiles(RUN_ID);
  const persist = files.persist;
  const configFile = files.configFile;
  const devLog = files.devLog;
  // Dev tree state. Populated as the start progresses so the catch below can
  // tear down whatever was already spawned: once `wrangler dev` exists, a
  // failure here must not leak it (the caller has no server object yet).
  // inflight/final live at state level so a retry (new dev, new stop cycle)
  // can run stop() again instead of replaying the first stop's outcome.
  const devState = { dev: null, pgid: null, logStream: null, abortStart: null };
  // ONE stop instance for the whole process: the signal path, the finally
  // block, a failed start and a port retry all share it (it re-arms itself
  // after a completed stop, see makeStop).
  state.stop ||= makeStop(devState);
  const stop = state.stop;
  const self = {
    base: null, port, persist, provider, snapshot, serverMode, runId: RUN_ID, configFile, devLog, seedFile: files.seedFile,
    get pgid() { return devState.pgid; }, stop,
  };
  state.server = self; // reachable by shutdown() while this start is in flight
  try {
    // Ephemeral signing material for the payment channels the tests drive.
    const waffoKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const waffoPriv = waffoKey.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
    const waffoPub = waffoKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const epayKey = 'epay_' + randomBytes(6).toString('hex');
    const creemSecret = 'creem_' + randomBytes(6).toString('hex');
    writeFileSync(configFile, JSON.stringify({
      name: 'newapi-verify-subscription',
      main: snapshot ? path.join(snapshot, 'src/billing/verify/worker.js') : path.join(ROOT, 'src/billing/verify/worker.js'),
      compatibility_date: '2025-06-01',
      assets: { directory: path.join(ROOT, 'public'), binding: 'ASSETS', run_worker_first: true },
      // Same database id as wrangler.toml: `wrangler d1 execute newapi-db
      // --persist-to <same dir>` then resolves to this very sqlite file.
      d1_databases: [{ binding: 'DB', database_name: 'newapi-db', database_id: '5322c9bc-c4da-4c64-bcf3-440ee6f70f29' }],
      kv_namespaces: [{ binding: 'KV', id: 'd6f6d0c919ec4f0397234bc124cb0aa1' }],
      vars: {
        APP_NAME: 'NewAPI', API_NAME: 'NewAPI', QUOTA_PER_DOLLAR: '500000', ENVIRONMENT: 'verification',
        AUTH_RATE_LIMIT_ENABLED: 'false', MODEL_RATE_LIMIT_ENABLED: 'false',
        PAYMENT_API_BASE: 'http://127.0.0.1:' + providerPort,
        PANCAKE_API_BASE: 'http://127.0.0.1:' + providerPort,
        STRIPE_API_SECRET: 'sk_test_ie_verify',
        STRIPE_WEBHOOK_SECRET: 'whsec_ie_verify',
        CREEM_WEBHOOK_SECRET: creemSecret,
        WAFFO_API_KEY: 'waffo_test_key',
        WAFFO_PRIVATE_KEY: waffoPriv,
        WAFFO_PUBLIC_KEY: waffoPub,
        PANCAKE_MERCHANT_ID_TEST: 'merchant_test',
        PANCAKE_PRIVATE_KEY_TEST: waffoPriv,
        PANCAKE_WEBHOOK_PUBLIC_KEY_TEST: waffoPub,
        EPAY_KEY: epayKey,
        BILLING_MAINTENANCE_ENABLED: 'true',
      },
      observability: { enabled: false },
    }, null, 2));
    // --server: mark the config so a later run's stale reaper keeps this
    // instance even if its ancestry is not recognisable (removed on stop).
    if (serverMode) writeFileSync(configFile + '.keep', String(process.pid));
    writeFileSync(devLog, '');
    const inspectorPort = String(await freePort());
    log('run ' + RUN_ID + ', inspector port ' + inspectorPort + ', config ' + configFile);
    // detached: the whole dev tree gets pgid == dev.pid; stop() kills the group
    // in-process (never pkill -f — there is an exact pgid).
    const spawnDev = () => {
      // /bin/sh 'exec': SIGINT must be ignored. Without a job-control shell a
      // background child is NOT moved out of the terminal's foreground group,
      // so a Ctrl+C / `kill -INT <pid>` aimed at this script would also hit
      // wrangler dev directly; the script reacts to SIGINT itself and takes
      // the group down in order (TERM → KILL), which is the only kill path.
      // SIGHUP keeps node's default (exit): a real hangup still ends dev.
      const dev = spawn('sh', [
        '-c', 'trap "" INT; exec "$0" "$@"', './node_modules/.bin/wrangler',
        '--cwd', ROOT, 'dev', '--config', configFile, '--port', String(port), '--ip', '127.0.0.1',
        '--persist-to', persist, '--local', '--inspector-port', inspectorPort,
      ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      devState.dev = dev;
      devState.pgid = dev.pid;
      return dev;
    };
    let dev = spawnDev();
    const stream = fs.createWriteStream(devLog);
    devState.logStream = stream;
    const writeChunk = (d) => { try { stream.write(d); } catch { /* stream closed during shutdown */ } };
    dev.stdout.on('data', writeChunk);
    dev.stderr.on('data', writeChunk);
    let base = 'http://127.0.0.1:' + port;
    // Spawn failure (ENOENT) or a deadline/signal while the worker is still
    // starting: reject instead of letting the event surface as an unhandled
    // 'error', and let the catch tear the group down. An early exit does NOT
    // abort: waitStarted polls dev.exitCode and throws itself, so the retry
    // below can tell a port collision from any other early exit.
    devState.spawnError = null;
    // The retry below reads devLog after the abort, so the abort waits for the
    // log chunks of the dead process to reach the file (stream 'finish').
    // An exit NEVER aborts: waitStarted polls d.exitCode, and a retry replaces
    // d. Once the worker answered, a dead dev surfaces through the per-attempt
    // timeouts with an "exited" message instead (no async abort can race a
    // port retry that has already installed its successor).
    const wire = (d) => {
      d.on('error', (e) => { devState.spawnError = e; devState.abortStart?.(new Error('wrangler dev failed to spawn: ' + e.message)); });
      d.on('exit', () => {});
    };
    wire(dev);
    devState.interrupt = () => devState.abortStart?.(new Error('verifier start interrupted (deadline/signal)'), 'shutdown');
    const wrangler = (extra) => captureAll('./node_modules/.bin/wrangler', ['d1', 'execute', 'newapi-db', '--local', '--persist-to', persist, ...extra], { cwd: ROOT });
    log('verifier at ' + base + ' (dev group ' + dev.pid + ')');
    // wait until the Worker answers, then initialise its database
    let started = Date.now();
    // Everything from here on runs under an abortable start: a spawn failure,
    // an early exit or an interrupt rejects `guard.promise` and whichever
    // await or HTTP wait is in progress gives up immediately. After a port
    // collision retry a fresh guard is built; the dead process's exit listener
    // holds the old guard and cannot abort the new start.
    let guard = abortableStart(devState);
    const waitStarted = async () => {
      for (;;) {
        if (devState.spawnError) throw devState.spawnError;
        if (dev.exitCode !== null || dev.signalCode !== null) throw new Error('wrangler dev exited (' + (dev.exitCode ?? dev.signalCode) + '), see ' + devLog);
        try {
          const r = await guard.race(fetch(base + '/config', { signal: AbortSignal.timeout(3000) }));
          if (r.status < 500) return;
        } catch (e) { if (guard.aborted) throw e; /* not yet */ }
        if (Date.now() - started > 180000) throw new Error('worker did not start, see ' + devLog);
        await guard.race(sleep(1000));
      }
    };
    // A port collision kills dev before it has touched the D1 file (schema and
    // seed run only after /config answers), so retrying on a new port is safe.
    for (let attempt = 0; ; attempt++) {
      try {
        await waitStarted();
        break;
      } catch (e) {
        const logText = existsSync(devLog) ? readFileSync(devLog, 'utf8') : '';
        // A signal/deadline abort is the shutdown path's business (it kills
        // the group and owns the exit code): never retry it.
        if (guard.aborted && guard.kind === 'shutdown') throw e;
        const portClash = attempt < 3 && /Address already in use/.test(logText);
        if (!portClash) throw e;
        const old = dev; // dead: waitStarted saw its exit
        await stop(); // tear the dead group down (keeps logStream)
        if (groupAlive(old.pid)) throw new Error('wrangler dev group ' + old.pid + ' survived teardown after a port collision');
        stop.rearm(); // that stop's outcome must not be replayed for the next dev
        port = await freePort();
        base = 'http://127.0.0.1:' + port;
        writeFileSync(devLog, '');
        log(`port ${old.spawnargs ? old.spawnargs[old.spawnargs.indexOf('--port') + 1] : '?'} already in use, retrying on ${port} (attempt ${attempt + 1})`);
        dev = spawnDev();
        wire(dev);
        started = Date.now();
        guard = abortableStart(devState);
        log('verifier at ' + base + ' (dev group ' + dev.pid + ')');
      }
    }
    // schema / seed run after /config answered, but dev can still die here:
    // a signal/deadline abort makes these settles user errors, and devExited()
    // catches a plain exit at each step.
    const devExited = (what) => (dev.exitCode !== null || dev.signalCode !== null)
      ? new Error(`wrangler dev exited (${dev.exitCode ?? dev.signalCode}) while ${what}, see ` + devLog) : null;
    const wr = (p) => guard.race(p);
    log('applying schema.sql + seed to the throw-away D1');
    const schema = await wr(wrangler(['--file', 'schema.sql']));
    if (devExited('applying schema')) throw devExited('applying schema');
    if (schema.code !== 0) throw new Error('schema failed:\n' + schema.out);
    execFileSync('python3', ['-c', `
import importlib.util
spec = importlib.util.spec_from_file_location('seed', 'scripts/seed.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
open(${JSON.stringify(files.seedFile)}, 'w').write(m.build_sql(${JSON.stringify(ADMIN_PW)}, reset=True))
`], { cwd: ROOT });
    const seeded = await wr(wrangler(['--file', files.seedFile]));
    if (seeded.code !== 0) throw new Error('seed failed:\n' + seeded.out);
    if (devExited('applying seed')) throw devExited('applying seed');
    devState.abortStart = null;
    dev.removeAllListeners('exit');
    return {
      ...self,
      base,
      // secrets the suite signs with (same values as the worker's env)
      // The suite independently signs callbacks; give it exactly the secrets
      // the Worker verifies against (including the Stripe webhook secret).
      env: {
        EPAY_KEY: epayKey,
        CREEM_WEBHOOK_SECRET: creemSecret,
        STRIPE_WEBHOOK_SECRET: 'whsec_ie_verify',
        WAFFO_PUBLIC_KEY: waffoPub,
        WAFFO_PRIVATE_KEY: waffoPriv,
      },
    };
  } catch (e) {
    // Dev spawned but the server never became usable: kill the group now,
    // close the provider and log stream here (no server object exists yet, so
    // a finally-style `if (server) server.stop()` could never have done it).
    if (devState.pgid) {
      const r = await stop();
      if (!r.clean) warn('verifier group survived teardown after start failure: ' + r.survivors.join(' | '));
    }
    await closeProvider(provider);
    throw e;
  }
}

// Race a promise against the start being aborted (spawn error / early exit /
// deadline). The losing promise's own rejection is handled, so no unhandled
// rejection is left behind when the abort wins.
function abortableStart(state) {
  let rejectAbort;
  const aborted = new Promise((_, rej) => { rejectAbort = rej; });
  aborted.catch(() => {});
  const guard = {
    aborted: false,
    // 'shutdown' = a signal/deadline tore this start down (that shutdown owns
    // the exit code); 'exit' = the dev process died on its own.
    kind: null,
    race: (p) => { p.catch?.(() => {}); return Promise.race([p, aborted]); },
    abort: (err, kind = 'exit') => { if (guard.aborted) return; guard.aborted = true; guard.kind = kind; rejectAbort(err); },
  };
  state.abortStart = (err, kind) => guard.abort(err, kind);
  state.guard = guard;
  return guard;
}

// The listening socket is a handle of its own: it must be closed and its
// 'close' callback (fires once every connection is gone) awaited, or node
// cannot exit and the watchdog below has to force it — even after a PASS.
async function closeProvider(provider) {
  if (!provider) return;
  await new Promise((resolve) => {
    const done = () => resolve();
    try {
      provider.close(done); // callback fires after the last connection is gone
      provider.closeAllConnections?.();
    } catch { done(); } // already closed
    provider.once('close', done);
  });
}

// stop(): SIGTERM the group → wait for the leader's exit (or 5 s) →
// waitForGroupDeath (5 s) → SIGKILL the group → wait 5 s → report survivors.
// Never throws; ESRCH means the group is already gone (success). Idempotent.
function makeStop(state) {
  let inflight = null;
  let final = null;
  // NOTE: not `return stop` followed by `function stop`: ASI makes that a
  // `return <function expr>` and stop.rearm below silently never runs.
  stop.rearm = () => { if (!inflight) final = null; };
  return stop;

  function stop() {
    // A stop already recorded its outcome: report it again instead of racing
    // the signal path and the finally block against each other.
    if (final) return Promise.resolve(final);
    if (inflight) return inflight;
    inflight = (async () => {
      const { dev, pgid, logStream } = state;
      // started by a signal/deadline before startVerifier returned: make the
      // start fail now (the start would otherwise spin for 180 s)
      state.abortStart?.(new Error('verifier start interrupted during shutdown'), 'shutdown');
      let clean = true;
      if (pgid) {
        if (groupAlive(pgid)) {
          const t0 = Date.now();
          killGroup(pgid, 'SIGTERM');
          const leader = await exited(dev, TERM_WAIT_MS);
          let r = await groupMemberDeath(dev, pgid, leader ? 0 : TERM_WAIT_MS);
          if (!r.dead) {
            killGroup(pgid, 'SIGKILL');
            r = await groupMemberDeath(dev, pgid, KILL_WAIT_MS);
          }
          clean = r.dead;
          log(`verifier group ${pgid} ${clean ? 'gone' : 'STILL ALIVE'} after ${Date.now() - t0}ms`);
          if (!clean) warn('verifier group did not die cleanly: ' + groupMembers(pgid).join(' | '));
        } else {
          await exited(dev, 1000); // leader already dead: just reap it
        }
      }
      // Drop the pipes only once the group is dead: a live member would
      // otherwise die of SIGPIPE on its next log line instead of being killed
      // (the source of the leak this rewrite exists to remove).
      releaseChildStreams(dev);
      if (logStream) await new Promise((resolve) => { logStream.end(resolve); });
      final = { clean, survivors: clean ? [] : groupMembers(pgid) };
      inflight = null; // a replaced dev (port retry) needs a fresh stop cycle
      return final;
    })().catch((e) => { inflight = null; throw e; });
    return inflight;
  }
  // rearm: forget a completed stop so the next dev (port retry) gets a real
  // stop cycle. No-op while one is in flight.
}

// Only after the group is confirmed dead: a live workerd still holds the
// sqlite files (deleting under it races the lock and destroys evidence).
// `ok` is the outcome recorded on the run object (set by the main IIFE) —
// never a local variable of the caller, which would still read its initial
// `false` and keep the logs of every successful run around forever.
function cleanupRunDirs(server, { ok }) {
  if (!server?.runId) return;
  // --server handed the dev to whoever launched it: its config/persist are
  // the handle they were given, keep them (only the .keep marker goes).
  if (server.serverMode) { try { rmSync(runFiles(server.runId).configFile + '.keep', { force: true }); } catch { /* gone */ } return; }
  const files = runFiles(server.runId);
  const remove = (p) => {
    // Already gone: a later killStaleVerifiers() reaped this run's orphan
    // (its verify script was dying), so this run cannot have created it.
    if (!existsSync(p)) { log('run dir already gone: ' + p); return; }
    try { rmSync(p, { recursive: true, force: true }); } catch (e) { warn('could not remove ' + p + ': ' + e.message); }
  };
  for (const p of [files.persist, files.snapshot, files.configFile, files.configFile + '.keep', files.seedFile]) remove(p);
  if (ok) for (const p of [files.devLog, files.suiteLog]) remove(p);
  else log('run failed: keeping ' + files.devLog + (existsSync(files.suiteLog) ? ' and ' + files.suiteLog : ''));
  // never remove TMP itself: other runs / sessions share it.
}

// --debug: replay the channel-configuration and webhook requests with full
// response bodies so a failure is visible (not a test verdict).
async function debugChannels(server) {
  const out = [];
  let n = 0;
  const call = async (method, path, { body, headers = {}, cookie, raw, form } = {}) => {
    const h = { 'user-agent': 'verify-debug', 'cf-connecting-ip': '10.99.1.' + (++n), ...headers };
    let payload;
    if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
    else if (raw !== undefined) payload = raw;
    else if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    if (cookie) h.cookie = cookie;
    const r = await fetch(server.base + path, { method, headers: h, body: payload });
    const text = await r.text();
    out.push(`${method} ${path} -> ${r.status} ${text.slice(0, 400)}`);
    return { r, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  await call('GET', '/api/subscription/plans');
  const login = await call('POST', '/api/user/login', { body: { username: 'admin', password: ADMIN_PW } });
  const cookie = (login.r.headers.get('set-cookie') || '').split(';')[0];
  const conf = process.env.DEBUG_CONF ? JSON.parse(process.env.DEBUG_CONF) : null;
  if (conf) {
    const r = await call('POST', '/api/option/payment_config', { body: conf, cookie });
    out.push('  stored: ' + JSON.stringify(r.json));
    await call('POST', '/api/option/payment_compliance', { body: { confirmed: true }, cookie });
  }
  await call('GET', '/api/user/topup/info', { cookie });
  const amt = process.env.DEBUG_AMOUNT;
  if (amt) {
    await call('POST', '/api/user/amount', { body: { amount: Number(amt) }, cookie });
    await call('POST', '/api/user/stripe/amount', { body: { amount: Number(amt) }, cookie });
  }
  if (process.env.DEBUG_EPAY) {
    const p = await call('POST', '/api/user/pay', { body: { amount: 10, payment_method: 'alipay' }, cookie });
    if (p.json?.data) {
      const params = { ...p.json.data, trade_no: 'EP1', trade_status: 'TRADE_SUCCESS' };
      await call('POST', '/api/user/epay/notify', { form: params });
    }
  }
  return out.join('\n');
}

// Current run; shared with the main IIFE so shutdown() can reach either.
// ok: outcome of the run so far — read by shutdown()/cleanupRunDirs and set by
// the main IIFE as the run progresses (logs survive only a failed run).
// helpers: captureAll children still running (backtest, wrangler d1 executes)
const state = { suiteChild: null, suiteTimer: null, server: null, ok: false, helpers: new Set() };

async function runSuite(server, snapshot) {
  log('running tests/test_subscription_payment.mjs against ' + server.base);
  const suiteLog = runFiles(server.runId).suiteLog;
  // detached: the suite (which itself starts wrangler d1 children) gets its
  // own group, so killSuite() can kill the whole tree, not just node.
  const child = spawn('node', [path.join(snapshot || ROOT, 'tests/test_subscription_payment.mjs')], {
    cwd: ROOT, env: { ...process.env, ...server.env, BASE: server.base, WRANGLER_VERIFY_PERSIST: server.persist, VERIFY_ROOT: ROOT },
    stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  child.pgid = child.pid;
  state.suiteChild = child;
  // owned buffers: the Worker lives in another process group and must not be
  // able to keep the captured pipes open
  const out = fs.createWriteStream(suiteLog);
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  let code = null;
  state.suiteTimer = setTimeout(() => { killSuite(); }, 15 * 60 * 1000);
  // Count node's exit, not the stdio handles: the suite's "== n/m passed"
  // search below needs the file drained, and that happens in `out.end` below.
  await new Promise((resolve) => {
    child.on('exit', (c) => { code = c; finish(); });
    child.on('error', () => { code = -1; finish(); });
    function finish() { clearTimeout(state.suiteTimer); setTimeout(resolve, 500); }
  });
  state.suiteChild = null;
  clearTimeout(state.suiteTimer);
  state.suiteTimer = null;
  // reap anything the suite left behind in its own group (e.g. a wrangler d1 child)
  reapGroup(child);
  await new Promise((r) => out.end(r));
  const text = fs.readFileSync(suiteLog, 'utf8');
  console.log(text);
  // The suite's first lines are comments; identify our run by BASE and the
  // verdict line rather than by line 1 (which never contains BASE).
  if (!text.includes(server.base)) { log('SUITE OUTPUT IS NOT FROM THIS RUN'); return false; }
  const m = text.match(/^== (\d+)\/(\d+) passed/gm);
  const baseLine = text.split('\n').find((l) => l.includes(server.base)) || '';
  log('suite target: ' + baseLine.trim().slice(0, 160) + ' (expected ' + server.base + ')');
  log('suite exit ' + code + (m ? ', ' + m[m.length - 1] : ''));
  return code === 0;
}

// SIGKILL a helper child's whole group (the child was spawned detached, so its
// pgid is its pid). ESRCH means it is already gone.
function reapGroup(child) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } }
}

function killSuite() {
  const c = state.suiteChild;
  if (!c) return;
  if (c.exitCode === null && c.signalCode === null) reapGroup(c);
  // children it forked (wrangler d1 executes) can outlive node: same group.
  reapGroup(c);
}

// Deadline/signal shutdown: every helper still running (the backtest python,
// a wrangler d1 execute) is killed with its group.
function killHelpers() {
  for (const c of state.helpers) reapGroup(c);
}

async function runBacktest(server) {
  log('running python backtest (local, --no-reseed) against ' + server.base);
  const md = path.join(ROOT, 'reports/backtest-local.md');
  const json = path.join(ROOT, 'reports/backtest-local.json');
  const beforeMd = fs.existsSync(md) ? fs.readFileSync(md) : null;
  const beforeJson = fs.existsSync(json) ? fs.readFileSync(json) : null;
  // BT_CMD=/path/to/backtest.py overrides the script (e.g. a local copy);
  // default is the repo's.
  const btScript = process.env.BT_CMD || path.join(ROOT, 'tests/backtest.py');
  const r = await captureAll('python3', [btScript, '--mode', 'local', '--no-reseed', '--base', server.base], { cwd: ROOT, detached: true });
  // the python may have left a wrangler d1 child behind in its (now leaderless) group
  if (r.lastChild) reapGroup(r.lastChild);
  const tail = r.out.trim().split('\n').slice(-3).join(' | ');
  if (beforeMd) fs.writeFileSync(md, beforeMd);
  if (beforeJson) fs.writeFileSync(json, beforeJson);
  if (r.code !== 0) console.log(r.out.split('\n').filter((l) => l.includes('FAIL')).join('\n'));
  log('backtest: ' + tail);
  return r.code === 0;
}

// ---- one shutdown path for finally, signals and the deadline ----
let server = null; // current run, shared with shutdown()
(async () => {
  const serverMode = process.argv.includes('--server');
  const debug = process.argv.includes('--debug');
  let code = 2;
  let shuttingDown = null;
  let deadline = null;
  let sigCount = 0;
  const signals = { SIGINT: 130, SIGTERM: 143 };

  // Set process.exitCode and let node exit naturally; every handle the run
  // owns is closed by shutdown() so this really happens (watchdog reports if
  // not). The watchdog is unref()ed: it must never be the reason a finished
  // run stays alive — it only fires if node is still alive for another reason.
  function finish(c) {
    process.exitCode = c;
    const wd = setTimeout(() => {
      // Still alive: a handle was missed. Report it, do not rewrite the exit code.
      warn('did not exit within ' + (EXIT_WATCHDOG_MS / 1000) + 's of shutdown (a handle was left open) — forcing exit');
      process.exit(process.exitCode ?? 0);
    }, EXIT_WATCHDOG_MS);
    wd.unref?.();
  }

  // Idempotent. The only place that touches the run: suite child and timer,
  // the wrangler group (stop()), the provider listener, the run dirs, the
  // .keep marker (via cleanupRunDirs) and finally the exit code.
  async function shutdown(c) {
    if (shuttingDown) return shuttingDown;
    state.shutdownRequested = true;
    shuttingDown = (async () => {
      if (deadline) { clearTimeout(deadline); deadline = null; }
      killSuite();
      killHelpers();
      if (state.suiteTimer) { clearTimeout(state.suiteTimer); state.suiteTimer = null; }
      let clean = true;
      // state.server is set for the whole life of startVerifier (a failed start
      // tears its own provider/group down), so a deadline or signal during
      // startup always has a provider stub and a group to close.
      const sv = state.server; // same object the main IIFE keeps in its own `server`
      if (sv) {
        const r = await sv.stop();
        clean = r.clean;
        await closeProvider(sv.provider);
        server = null; state.server = null;
        // state.ok is the outcome set by the main flow (never this closure's copy)
        if (clean) cleanupRunDirs(sv, { ok: state.ok });
        else warn('run dirs kept: verifier group ' + sv.pgid + ' is still alive');
      }
      process.removeAllListeners('SIGINT');
      process.removeAllListeners('SIGTERM');
      if (sv?.serverMode) log('server stopped (BASE=' + sv.base + ')');
      finish(c);
      return { clean };
    })();
    return shuttingDown;
  }

  // Both modes register the same pair. First signal: stop the suite child,
  // await the full shutdown and let node exit with 130/143. Second signal
  // (counted independently of the shutdown promise, so a signal that lands
  // while the finally block is awaiting shutdown() still counts): exit now.
  for (const [sig, c] of Object.entries(signals)) {
    process.on(sig, () => {
      sigCount += 1;
      if (sigCount >= 2) { warn('second ' + sig + ': exiting immediately'); process.exit(1); }
      log(sig + ' received: stopping the verifier group');
      killSuite();
      shutdown(c);
    });
  }

  // In-node deadline — the ONLY timeout (never an outer `timeout` wrapper):
  // SIGKILL the suite child, then the full shutdown, then process.exit(2) so
  // nothing in the main flow can resume and overwrite the exit code.
  deadline = setTimeout(() => {
    warn('run deadline exceeded (' + RUN_DEADLINE_MS + 'ms): killing the suite and the verifier group');
    killSuite();
    killHelpers();
    shutdown(2).then(() => exitNow(2), () => exitNow(2));
  }, RUN_DEADLINE_MS);
  const exitNow = (c) => { process.exitCode = c; process.exit(c); };

  // Stale reap runs on EVERY path. Order matters: this run's cleanup (the
  // finally block) must come first, while this script is still alive — once it
  // exits, this run's own dev tree becomes an unparented orphan whose snapshot
  // directory killStaleVerifiers() would happily delete as "stale".
  try {
    await killStaleVerifiers();
    const snapshot = process.env.RUN_FROM_REPO === '1' ? null : snapshotSources(RUN_ID);
    server = await startVerifier({ snapshot, serverMode });
    state.server = server;
    if (debug) {
      console.log(await debugChannels(server));
      console.log(await debugWebhooks(server));
      state.ok = true; code = 0;
      return;
    }
    if (serverMode) {
      // Hand ownership to whoever is driving: no shutdown when this IIFE
      // returns; the provider stub keeps node alive until a signal arrives.
      // The in-node deadline must not fire here — it would kill a server the
      // operator asked to keep.
      clearTimeout(deadline);
      deadline = null;
      log(`server ready (keep marker ${server.configFile}.keep):`);
      console.log('BASE=' + server.base);
      console.log('WRANGLER_VERIFY_PERSIST=' + server.persist);
      return;
    }
    const suiteOk = await runSuite(server, server.snapshot);
    let btOk = true;
    if (shuttingDown || state.shutdownRequested) return; // interrupted mid-suite: shutdown owns the exit
    if (suiteOk && process.env.SKIP_FULL_BACKTEST !== '1') btOk = await runBacktest(server);
    log(suiteOk ? 'billing suite PASSED' : 'billing suite FAILED');
    if (suiteOk && process.env.SKIP_FULL_BACKTEST !== '1') log(btOk ? 'backtest PASSED' : 'backtest FAILED');
    state.ok = suiteOk && btOk;
    code = state.ok ? 0 : 1;
  } catch (e) {
    const stopping = () => shuttingDown || state.shutdownRequested;
    // An interrupted start (deadline/signal already shutting down) is the
    // shutdown path's business; its exit code stands.
    if (stopping()) log('start stopped early by shutdown: ' + e.message);
    else console.error('[verify] ERROR', e.stack || e);
    state.ok = false;
    if (!stopping()) code = 2;
  } finally {
    if (!serverMode) await shutdown(code);
  }
})();
