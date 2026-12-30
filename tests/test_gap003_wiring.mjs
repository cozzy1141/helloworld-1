// GAP-003 production-wiring check (all offline, no real provider calls).
//   node tests/test_gap003_wiring.mjs
//
// The rescued protocol modules already contain their own behaviour tests
// (test_gap003_e2e / _unit / _module). This file closes the remaining wiring
// question: are those modules actually reachable from the Worker entry and
// from the registered cron dispatcher, and do the consume-log writes use the
// GAP-031 four-field helper?
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { world } from './gap003/harness.mjs';
import {
  bridgeOwnsPath, routeTaskProtocol,
} from '../src/tasks/bridge_gap003.js';
import { matchTaskProtocolRoute } from '../src/tasks/routes_gap003.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel) => readFileSync(join(here, '..', rel), 'utf8');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e?.message || e}`); }
}

console.log('== production entry wiring ==');

await t('index.js registers the protocol router before the generic /v1 relay', () => {
  const code = src('src/index.js');
  assert.match(code, /import \{ routeTaskProtocolRequest \} from '\.\/tasks\/routes_gap003\.js'/);
  assert.match(code, /import \{ pollDueProtocolTasks \} from '\.\/tasks\/protocol_engine\.js'/);
  const hook = code.indexOf('await routeTaskProtocolRequest(request.clone(), env, ctx, { requestId })');
  assert.ok(hook > 0, 'protocol route hook must exist');
  assert.match(code.slice(hook, hook + 180), /if \(protocolResponse\) return protocolResponse/);
  const generic = code.indexOf("path.startsWith('/v1/') || path.startsWith('/v1beta/')", hook);
  assert.ok(generic > hook, 'protocol router must run before the generic relay branch');
});

await t('scheduled() dispatches the registered GAP-003 protocol poller', () => {
  const index = src('src/index.js');
  assert.match(index, /cronRegistry\.dispatchScheduled\(event, env, ctx, \{ handlers \}\)/);
  const cron = src('src/cron_tasks.js');
  assert.match(cron, /import \{ pollDueProtocolTasks \} from '\.\/tasks\/protocol_engine\.js'/);
  const at = cron.indexOf("name: 'protocol_task_poll'");
  assert.ok(at > 0, 'protocol_task_poll must be registered');
  assert.match(cron.slice(at, at + 350), /handler: \(\{ env \}\) => pollDueProtocolTasks\(env\)/);
  assert.match(cron.slice(at, at + 350), /cron: MINUTE_CRON/);
  assert.match(src('wrangler.toml'), /crons = \[[^\]]*"\* \* \* \* \*"/);
});

await t('all eight rescued modules are reachable from the entry import graph', () => {
  const index = src('src/index.js');
  const routes = src('src/tasks/routes_gap003.js');
  const engine = src('src/tasks/protocol_engine.js');
  const bridge = src('src/tasks/bridge_gap003.js');
  assert.match(index, /from '\.\/tasks\/routes_gap003\.js'/);
  assert.match(index, /from '\.\/tasks\/protocol_engine\.js'/);
  for (const [name, code] of [
    ['veo', routes], ['image_plugin', routes], ['wire', routes], ['protocols', routes],
    ['http_gap003', routes],
  ]) {
    assert.match(code, new RegExp(`from '\\./${name}\\.js'`), `${name} must be in the import graph`);
  }
  assert.match(engine, /from '\.\/veo\.js'/);
  assert.match(engine, /from '\.\/image_plugin\.js'/);
  // bridge_gap003 is the opt-in facade for hosts that already parsed auth;
  // the Worker enters through routes_gap003 directly (auth lives there).
  assert.match(bridge, /from '\.\/routes_gap003\.js'/);
  assert.match(bridge, /export async function routeTaskProtocol/);
});

await t('test:unit registers the three GAP-003 suites', () => {
  const script = JSON.parse(src('package.json')).scripts['test:unit'];
  for (const name of ['test_gap003_e2e.mjs', 'test_gap003_unit.mjs', 'test_gap003_module.mjs']) {
    assert.match(script, new RegExp(`tests/${name.replace('.', '\\.')}`));
  }
});

await t('every bill()/addLog() write site carries the GAP-031 four fields', () => {
  const files = [
    'src/index.js', 'src/plugin_management_gap008.js', 'src/realtime_ws.js',
    'src/responses_ws.js', 'src/relay/mj_billing.js', 'src/relay/pipeline.js',
    'src/tasks/service.js', 'src/tasks/protocol_engine.js',
  ];
  let sites = 0;
  for (const file of files) {
    const lines = src(file).split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!/\b(?:db\.)?addLog\(env?\.?D?B?[,)]|\baddLog\(DB,|\baddLog\(env\.DB,/.test(lines[i])) continue;
      const window = lines.slice(i, i + 30).join('\n');
      assert.match(window, /logExtraFields\(|use_time:/, `${file}:${i + 1} missing GAP-031 fields`);
      sites++;
    }
  }
  assert.ok(sites >= 12, `expected at least 12 write sites, found ${sites}`);
});

console.log('== protocol claim surface ==');

await t('bridge and router agree on every host-protocol operation', () => {
  const claimed = [
    '/v1/responses', '/v1/responses/resp_x', '/v1/videos', '/v1/videos/task_x',
    '/v1/videos/task_x/content', '/v1beta/models/veo-3.1-generate-preview:predictLongRunning',
    '/v1beta/models/veo-3.1-generate-preview/operations/task_x',
    '/v1/images/generations', '/v1/images/edits',
  ];
  for (const path of claimed) {
    assert.ok(matchTaskProtocolRoute(path), `router must match ${path}`);
    assert.equal(bridgeOwnsPath(path), true, `bridge must own ${path}`);
  }
  for (const path of ['/v1/chat/completions', '/v1/messages', '/v1/videos/task_x/remix']) {
    assert.equal(matchTaskProtocolRoute(path), null, path);
    assert.equal(bridgeOwnsPath(path), false, path);
  }
});

await t('unclaimed bridge request falls through without touching the provider', async () => {
  const h = await world();
  const req = new Request('http://gw.test/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o', messages: [] }),
  });
  const res = await routeTaskProtocol(req, h.env, { waitUntil() {} }, {
    url: new URL(req.url), path: '/v1/chat/completions',
    user: h.user, pricingCfg: h.pricingCfg, groupCtx: h.groupCtx,
  });
  assert.equal(res, null);
  assert.equal(h.upstream.calls.length, 0);
});

console.log(`\nGAP-003 wiring: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
