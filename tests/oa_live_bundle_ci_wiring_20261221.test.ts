/**
 * OA-LIVE-BUNDLE-STALE-20261221: the committed live bundle drifted because the
 * freshness gate only ran in the main deploy job. Source fixes merge into beta
 * (and PRs) long before main, so the same `build-wave3-release.sh --check` must
 * be wired there too. This guards the wiring, not the build itself (the build
 * script's stale/fresh behavior is covered by oa_wave3_build_entry_selection).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const WORKFLOW = path.join(process.cwd(), ".github", "workflows", "deploy.yml");

test("bundle freshness gate is wired to beta pushes and pull requests", () => {
  assert.ok(
    existsSync(WORKFLOW),
    `workflow not found: ${WORKFLOW} (run the suite from the repo root)`
  );
  const yml = readFileSync(WORKFLOW, "utf-8");

  // The real gate, not a duplicated or relaxed variant.
  assert.match(yml, /bash scripts\/build-wave3-release\.sh --check/);

  // Drift accumulates on beta merges and in PRs: both must trigger CI.
  assert.match(yml, /push:\s*\n\s*branches:\s*\[main, beta\]/);
  assert.match(yml, /pull_request:\s*\n\s*branches:\s*\[main, beta\]/);

  // Wiring the gate must not make beta/PR deploy.
  assert.match(yml, /if:\s*github\.ref == 'refs\/heads\/main'/);
});
