// newapi · D1 realtime prep · live checklist reader (no network, no key output).
//
// Reads reports/d1-realtime-true-key-checklist.json and reports which required
// environment variables are present. It never prints a value, never dials a
// provider and never writes a file.
//
//   node scripts/d1-realtime-live-checklist.mjs
//   node scripts/d1-realtime-live-checklist.mjs --json
//   node scripts/d1-realtime-live-checklist.mjs --require-key   # exit 1 if a minimal key item is missing

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const checklist = JSON.parse(readFileSync(join(root, 'reports', 'd1-realtime-true-key-checklist.json'), 'utf8'));
const args = new Set(process.argv.slice(2));
const jsonOnly = args.has('--json');
const requireKey = args.has('--require-key');

function envName(name) {
  return /[<>]/.test(name) || /_CREDENTIALS$/.test(name) ? null : name;
}

function envState(name) {
  const key = envName(name);
  if (!key) return { name, key: null, state: 'provider-specific' };
  const value = process.env[key];
  return { name, key, state: value && String(value).trim() ? 'set' : 'missing' };
}

function inspect(item) {
  const required = (item.requires_env || []).map(envState);
  const optional = (item.optional_env || []).map(envState);
  return {
    id: item.id,
    title: item.title,
    required,
    optional,
    ready: required.every((r) => r.state === 'set'),
    blocked: required.filter((r) => r.state === 'missing').map((r) => r.name),
    manual: required.filter((r) => r.state === 'provider-specific').map((r) => r.name),
  };
}

const keyItems = (checklist.minimal_true_upstream_key || []).map(inspect);
const otherItems = (checklist.other_live_checks_not_upstream_key || []).map(inspect);
const conditionalItems = (checklist.conditional_upstream_key_not_minimal || []).map(inspect);
const keyReady = keyItems.length > 0 && keyItems.every((i) => i.ready);

const payload = {
  schema: 'newapi.d1-realtime.live-checklist-status.v1',
  offline_gate: checklist.offline_gate,
  minimal_upstream_key_ready: keyReady,
  minimal_true_upstream_key: keyItems,
  other_live_checks: otherItems,
  conditional_upstream_key_not_minimal: conditionalItems,
  offline_gaps: checklist.offline_gaps_not_key_related || [],
};

if (jsonOnly) {
  console.log(JSON.stringify(payload, null, 2));
} else {
  console.log('D1 realtime live checklist (env names only; values are never read out)');
  console.log(`offline gate first: ${checklist.offline_gate}`);
  console.log('\nMinimal items that truly need UPSTREAM_API_KEY:');
  for (const item of keyItems) {
    const req = item.required.map((r) => `${r.name}=${r.state}`).join(', ');
    console.log(`  ${item.ready ? 'READY  ' : 'BLOCKED'} ${item.id}  ${item.title}`);
    console.log(`          ${req}`);
    if (item.blocked.length) console.log(`          missing: ${item.blocked.join(', ')}`);
    if (item.manual.length) console.log(`          manual/provider-specific: ${item.manual.join(', ')}`);
  }
  console.log('\nOther live checks (NOT satisfied by UPSTREAM_API_KEY):');
  for (const item of otherItems) {
    const req = item.required.map((r) => `${r.name}=${r.state}`).join(', ');
    console.log(`  ${item.ready ? 'READY  ' : 'BLOCKED'} ${item.id}  ${item.title}`);
    console.log(`          ${req}`);
    if (item.manual.length) console.log(`          manual/provider-specific: ${item.manual.join(', ')}`);
  }
  if (conditionalItems.length) {
    console.log('\nConditional upstream-key checks (NOT part of the minimal set):');
    for (const item of conditionalItems) {
      const req = item.required.map((r) => `${r.name}=${r.state}`).join(', ');
      console.log(`  ${item.ready ? 'READY  ' : 'BLOCKED'} ${item.id}  ${item.title}`);
      console.log(`          ${req}`);
    }
  }
  console.log('\nOffline gaps that do NOT need a key:');
  for (const gap of payload.offline_gaps) console.log(`  ${gap.id}: ${gap.gap}`);
  console.log(`\nminimal UPSTREAM_API_KEY set: ${keyReady ? 'READY' : 'NOT READY'}`);
}

if (requireKey && !keyReady) process.exitCode = 1;
