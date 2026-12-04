// Verify versioned prompts from their committed manifest. An explicit bundle
// path remains available for historical extraction, but normal checks do not
// depend on a legacy public asset.
//
//   node scripts/prompt_extract.mjs check
//   node scripts/prompt_extract.mjs write <bundlePath>   # historical import only
//
// Everything is plain Node (no deps). We only decode the specific string
// literals we care about via `new Function`, never executing bundle logic.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BUNDLE = process.argv[3] || null;

function readBundle() {
  const p = path.resolve(ROOT, BUNDLE);
  if (!fs.existsSync(p)) {
    console.error(`bundle not found: ${p}`);
    process.exit(2);
  }
  return { text: fs.readFileSync(p, 'utf8'), path: p, bytes: fs.statSync(p).size };
}

function must(re, src, what) {
  const m = src.match(re);
  if (!m) {
    console.error(`FAILED to locate ${what} in bundle (regex: ${re})`);
    process.exit(2);
  }
  return m;
}

// Decode a JS template-literal body (the bytes between the backticks).
// Only used for literals without ${...} interpolations.
function decodeTemplate(inner) {
  return new Function('return `' + inner + '`;')();
}

// Decode a JS double-quoted string literal (including its surrounding quotes).
function decodeStringLiteral(rawLiteral) {
  return new Function('return ' + rawLiteral + ';')();
}

function sha256(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function extract(bundleText) {
  const out = {};

  // 1. Base system prompt: `const Ug = `...`;`
  {
    const m = must(/const Ug = `([\s\S]*?)`;/, bundleText, 'system prompt (const Ug)');
    out.system = { symbol: 'Ug', at: bundleText.indexOf('const Ug = `'), text: decodeTemplate(m[1]) };
  }

  // 2. Compaction / branch summary instruction: __piV49BranchPrompt()
  {
    const m = must(
      /function __piV49BranchPrompt\(\) \{\s*return `([\s\S]*?)`;\s*\}/,
      bundleText,
      '__piV49BranchPrompt()',
    );
    out.compaction = {
      symbol: '__piV49BranchPrompt',
      at: bundleText.indexOf('function __piV49BranchPrompt()'),
      text: decodeTemplate(m[1]),
    };
  }

  // 3. Summarizer system line: __piV49SummarySystemPrompt()
  {
    const m = must(
      /function __piV49SummarySystemPrompt\(\) \{\s*return ("[\s\S]*?");\s*\}/,
      bundleText,
      '__piV49SummarySystemPrompt()',
    );
    out.summarySystem = {
      symbol: '__piV49SummarySystemPrompt',
      at: bundleText.indexOf('function __piV49SummarySystemPrompt()'),
      text: decodeStringLiteral(m[1]),
    };
  }

  // 4. Post-summary preamble: __piV49BranchPreamble()
  {
    const m = must(
      /function __piV49BranchPreamble\(\) \{\s*return ("[\s\S]*?");\s*\}/,
      bundleText,
      '__piV49BranchPreamble()',
    );
    out.preamble = {
      symbol: '__piV49BranchPreamble',
      at: bundleText.indexOf('function __piV49BranchPreamble()'),
      text: decodeStringLiteral(m[1]),
    };
  }

  // 5. Summary injection wrapper: __piV49BranchText(summary)
  {
    const i = bundleText.indexOf('function __piV49BranchText(');
    const seg = bundleText.slice(i, i + 600);
    const prefix = must(/return \(\s*("[^"]*")\s*\+/, seg, 'branchText prefix');
    const suffix = must(/String\(summary \|\| ""\)\s*\+\s*("[^"]*")/, seg, 'branchText suffix');
    out.branchText = {
      symbol: '__piV49BranchText',
      at: i,
      prefix: decodeStringLiteral(prefix[1]),
      suffix: decodeStringLiteral(suffix[1]),
    };
  }

  // 6. Tool-call protocol template: dg(t)
  //    This template DOES contain ${...} interpolations, so we unescape the
  //    source body manually and resolve the two tag-name constants (_s / Rn)
  //    to their literal values. The remaining ${...} are the runtime tool
  //    list map and are kept verbatim as template code.
  {
    const i = bundleText.indexOf('function dg(t) {');
    const seg = bundleText.slice(i, i + 900);
    const body = must(/return t\.length\s*\?\s*`([\s\S]*?)`\s*:\s*"";/, seg, 'dg(t) template body');
    let t = body[1]
      .replace(/\\n/g, '\n')
      .replace(/\\`/g, '`')
      .replace(/\$\{_s\}/g, '<tool_call>')
      .replace(/\$\{Rn\}/g, '</tool_call>');
    out.toolCall = { symbol: 'dg', at: i, text: t };
    // sanity constants
    const c = must(/const _s = "<tool_call>",\s*\n?\s*Rn = "<\/tool_call>";/, bundleText, 'tag constants');
    if (!c) process.exit(2);
  }

  // 7. Conversation wrapper used inside __piV49Summarize promptText
  {
    const i = bundleText.indexOf('const promptText = `<conversation>');
    if (i < 0) {
      console.error('FAILED to locate conversation wrapper');
      process.exit(2);
    }
    const seg = bundleText.slice(i, i + 200);
    const m = must(/`<conversation>\\n\$\{conversation\}\\n<\/conversation>\\n\\n/, seg, 'conversation wrapper');
    out.conversationWrapper = {
      symbol: '__piV49Summarize.promptText',
      at: i,
      // Template with a runtime ${conversation} interpolation: unescape \n only,
      // leave the placeholder intact (no eval).
      text: m[0].slice(1).replace(/\\n/g, '\n'),
    };
  }

  return out;
}

const FILES = {
  system: 'prompts/system.md',
  compaction: 'prompts/compaction-summary.md',
  toolCall: 'prompts/tool-call-format.md',
};

function writeMode(ex) {
  for (const [key, rel] of Object.entries(FILES)) {
    const p = path.resolve(ROOT, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, ex[key].text); // exact bytes, no added trailing newline
    console.log(`wrote ${rel}  (${ex[key].text.length} chars, sha256 ${sha256(ex[key].text).slice(0, 16)}…)`);
  }
  // Machine-readable manifest with every decoded string + provenance.
  const manifest = {
    bundle: BUNDLE,
    bundleBytes: fs.statSync(path.resolve(ROOT, BUNDLE)).size,
    generatedBy: 'scripts/prompt_extract.mjs',
    prompts: {},
    companions: {},
  };
  for (const key of ['system', 'compaction', 'toolCall']) {
    manifest.prompts[key] = {
      file: FILES[key],
      symbol: ex[key].symbol,
      bundleOffset: ex[key].at,
      chars: ex[key].text.length,
      sha256: sha256(ex[key].text),
    };
  }
  manifest.companions.summarySystem = { symbol: ex.summarySystem.symbol, bundleOffset: ex.summarySystem.at, text: ex.summarySystem.text, sha256: sha256(ex.summarySystem.text) };
  manifest.companions.preamble = { symbol: ex.preamble.symbol, bundleOffset: ex.preamble.at, text: ex.preamble.text, sha256: sha256(ex.preamble.text) };
  manifest.companions.branchTextPrefix = { prefix: ex.branchText.prefix, suffix: ex.branchText.suffix };
  manifest.companions.conversationWrapper = { text: ex.conversationWrapper.text };
  const mp = path.resolve(ROOT, 'prompts/_prompt-manifest.json');
  fs.writeFileSync(mp, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`wrote prompts/_prompt-manifest.json`);
}

function checkMode(ex) {
  let ok = true;
  const rows = [];
  for (const [key, rel] of Object.entries(FILES)) {
    const p = path.resolve(ROOT, rel);
    if (!fs.existsSync(p)) {
      console.log(`[FAIL] ${rel} missing`);
      ok = false;
      continue;
    }
    const md = fs.readFileSync(p, 'utf8');
    const same = md === ex[key].text;
    rows.push({ rel, same, mdSha: sha256(md), bundleSha: sha256(ex[key].text), mdLen: md.length, bundleLen: ex[key].text.length });
    console.log(`[${same ? 'PASS' : 'FAIL'}] ${rel}  md=${md.length}B sha=${sha256(md).slice(0, 16)}  bundle=${ex[key].text.length}B sha=${sha256(ex[key].text).slice(0, 16)}`);
    if (!same) ok = false;
  }
  // Companion presence (substring proof against decoded bundle).
  const companions = [
    ['summarySystem', ex.summarySystem.text],
    ['preamble', ex.preamble.text],
    ['branchTextPrefix', ex.branchText.prefix],
    ['branchTextSuffix', ex.branchText.suffix],
  ];
  for (const [name, text] of companions) {
    const present = typeof text === 'string' && text.length > 0;
    console.log(`[${present ? 'PASS' : 'FAIL'}] companion ${name} decoded (${present ? text.length : 0}B)`);
    if (!present) ok = false;
  }
  console.log(ok ? '\nALL PROMPTS VERBATIM OK' : '\nPROMPT MISMATCH');
  process.exit(ok ? 0 : 1);
}

function checkAuthoritative() {
  const manifestPath = path.resolve(ROOT, 'prompts/_prompt-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  let ok = true;
  for (const [key, rel] of Object.entries(FILES)) {
    const p = path.resolve(ROOT, rel);
    const prompt = fs.readFileSync(p, 'utf8');
    const expected = manifest.prompts[key];
    const digest = sha256(prompt);
    const same = !!expected && digest === expected.sha256 && prompt.length === expected.chars;
    console.log(`[${same ? 'PASS' : 'FAIL'}] ${rel} chars=${prompt.length} sha256=${digest}`);
    if (!same) ok = false;
  }
  for (const [name, expected] of Object.entries(manifest.companions || {})) {
    const present = typeof expected.text === 'string' || (typeof expected.prefix === 'string' && typeof expected.suffix === 'string');
    console.log(`[${present ? 'PASS' : 'FAIL'}] companion ${name} manifest`);
    if (!present) ok = false;
  }
  console.log(ok ? '\\nALL VERSIONED PROMPTS OK' : '\\nPROMPT MANIFEST MISMATCH');
  process.exit(ok ? 0 : 1);
}

const mode = process.argv[2];
if (mode === 'check' && !BUNDLE) checkAuthoritative();
else if ((mode === 'write' || mode === 'check') && BUNDLE) {
  const bundle = readBundle();
  const ex = extract(bundle.text);
  console.log(`bundle: ${bundle.path} (${bundle.bytes} B)`);
  if (mode === 'write') writeMode(ex);
  else checkMode(ex);
} else {
  console.error('usage: node scripts/prompt_extract.mjs check | write|check <bundlePath>');
  process.exit(2);
}