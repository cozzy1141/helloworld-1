#!/usr/bin/env node
// Eval runner (Phase D).
//
// Modes:
//   --mode reference   overlay eval/references.mjs onto each task, run tests.
//                      Proves the corpus is solvable; this is the reproducible
//                      baseline (expect Tier A 10/10, Tier B 20/20).
//   --mode buggy       run each task as shipped (Tier A fail, Tier B stub fail).
//   --mode patch --dir <patchRoot>
//                      overlay <patchRoot>/<id>/** onto each task (agent edits),
//                      then run. Use for grading an agent's real produced patches.
//
// Optional:
//   --metrics <file>   JSON map id -> { tokens, cost, turns } merged into results
//                      (populate from a real agent run; deterministic modes use 0).
//   --out <file>       also write the report here.
//   --no-write         keep the repo tree clean: do not write eval/report.<mode>.json
//                      or eval/last-report.json. The report goes to --out when
//                      given, otherwise to a fresh directory under os.tmpdir().
//                      The default stays the legacy repo write for back-compat
//                      (the browser page can load those files); CI / integration
//                      runs should pass --no-write.
//
// The report schema matches eval/app.js (`EvalHarness.getReport()`), plus a
// `gate` block; the browser page can load it (see app.js "Load report").
//
// Node-only (fs/child_process). Authored for this repo; no third-party code.

import { mkdtempSync, cpSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { REFERENCES } from "./references.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TIER_A_REQUIRED = 10;
const TIER_B_REQUIRED = 40;

function parseArgs(argv) {
  const args = { mode: "reference", dir: null, out: null, metrics: null, noWrite: false };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === "--mode") args.mode = argv[++i];
    else if (key === "--dir") args.dir = argv[++i];
    else if (key === "--out") args.out = argv[++i];
    else if (key === "--metrics") args.metrics = argv[++i];
    else if (key === "--no-write") args.noWrite = true;
  }
  return args;
}

function runOnce(task, mode, patchRoot) {
  const srcDir = join(HERE, task.dir);
  const tmp = mkdtempSync(join(tmpdir(), `oa-eval-${task.id}-`));
  try {
    cpSync(srcDir, tmp, { recursive: true });
    if (mode === "reference") {
      const ref = REFERENCES[task.id];
      if (!ref) throw new Error(`no reference solution for ${task.id}`);
      writeFileSync(join(tmp, "solution.mjs"), ref);
    } else if (mode === "patch") {
      const patchDir = join(patchRoot, task.id);
      if (existsSync(patchDir)) cpSync(patchDir, tmp, { recursive: true });
    }
    const res = spawnSync(process.execPath, ["--test", task.test], {
      cwd: tmp,
      encoding: "utf8",
      timeout: 60000,
    });
    const passed = res.status === 0;
    const output = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    return { passed, status: passed ? "pass" : "fail", output };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function runTask(task, mode, patchRoot, maxAttempts) {
  let last = null;
  let attempts = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    last = runOnce(task, mode, patchRoot);
    if (last.passed) break;
  }
  const result = {
    id: task.id,
    tier: task.tier,
    category: task.category,
    title: task.title,
    status: last.status,
    tokens: 0,
    cost: 0,
    turns: 0,
    attempts,
  };
  if (!last.passed) result.detail = last.output.slice(-4000);
  return result;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const tasks = JSON.parse(readFileSync(join(HERE, "tasks.json"), "utf8")).tasks;
  const metrics = args.metrics && existsSync(args.metrics)
    ? JSON.parse(readFileSync(args.metrics, "utf8"))
    : {};
  if (args.mode === "patch" && !args.dir) {
    console.error("--mode patch requires --dir <patchRoot>");
    process.exit(2);
  }

  const maxAttempts = args.mode === "patch" ? 2 : 1;
  const results = tasks.map((task) => {
    const result = runTask(task, args.mode, args.dir, maxAttempts);
    const extra = metrics[task.id] ?? {};
    if (extra.tokens != null) result.tokens = Number(extra.tokens) || 0;
    if (extra.cost != null) result.cost = Number(extra.cost) || 0;
    if (extra.turns != null) result.turns = Number(extra.turns) || 0;
    return result;
  });

  const tierA = results.filter((row) => row.tier === "A");
  const tierB = results.filter((row) => row.tier === "B");
  const passA = tierA.filter((row) => row.status === "pass").length;
  const passB = tierB.filter((row) => row.status === "pass").length;
  const sum = (rows, field) => rows.reduce((acc, row) => acc + (Number(row[field]) || 0), 0);

  const totals = {
    total: results.length,
    pass: passA + passB,
    fail: results.length - passA - passB,
    pending: 0,
    tokens: sum(results, "tokens"),
    cost: Number(sum(results, "cost").toFixed(6)),
    turns: sum(results, "turns"),
  };
  const gate = {
    tierA: {
      pass: passA,
      total: tierA.length,
      required: TIER_A_REQUIRED,
      ok: passA >= TIER_A_REQUIRED,
    },
    tierB: {
      pass: passB,
      total: tierB.length,
      required: TIER_B_REQUIRED,
      ok: passB >= TIER_B_REQUIRED,
    },
  };
  const report = {
    generatedAt: new Date().toISOString(),
    mode: args.mode,
    skeleton: "one-agent/eval Phase D",
    bundle: "tests/fixtures/legacy-index/index-6b43af336f.js",
    note:
      args.mode === "reference"
        ? "Deterministic reference baseline (tokens/cost/turns are 0; pass --metrics to merge a real agent run)."
        : args.mode === "buggy"
          ? "As-shipped baseline: Tier A bugs and Tier B stubs fail by design."
          : "Agent-patch run; tokens/cost/turns come from --metrics when provided.",
    tiers: { A: { pass: passA, total: tierA.length }, B: { pass: passB, total: tierB.length } },
    gate,
    totals,
    results,
  };

  const payload = `${JSON.stringify(report, null, 2)}\n`;
  let reportPath;
  if (args.noWrite) {
    // Never touch the repo in this mode. --out is the explicit destination;
    // without it, keep the report in a fresh temp dir and print that path.
    const dir = args.out ? null : mkdtempSync(join(tmpdir(), `oa-eval-${args.mode}-`));
    reportPath = args.out || join(dir, `report.${args.mode}.json`);
    writeFileSync(reportPath, payload);
    if (dir) writeFileSync(join(dir, "last-report.json"), payload);
  } else {
    reportPath = join(HERE, `report.${args.mode}.json`);
    writeFileSync(reportPath, payload);
    writeFileSync(join(HERE, "last-report.json"), payload);
    if (args.out) writeFileSync(args.out, payload);
  }

  console.log(`mode=${args.mode}  total=${totals.total}  pass=${totals.pass}  fail=${totals.fail}`);
  console.log(`Tier A: ${passA}/${tierA.length}   Tier B: ${passB}/${tierB.length}`);
  const failing = results.filter((row) => row.status !== "pass").map((row) => row.id);
  if (failing.length) console.log(`failing: ${failing.join(", ")}`);
  console.log(`report: ${reportPath}`);
  if (args.noWrite) console.log("no-write: repo report files untouched");
  console.log(
    `regression gate (Tier A ${TIER_A_REQUIRED}/${tierA.length} + Tier B ${TIER_B_REQUIRED}/${tierB.length}): ${
      gate.tierA.ok && gate.tierB.ok ? "PASS" : "FAIL"
    }`,
  );

  if (args.mode === "reference" && (!gate.tierA.ok || !gate.tierB.ok)) process.exitCode = 1;
}

main();