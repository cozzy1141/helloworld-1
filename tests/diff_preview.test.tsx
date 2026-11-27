import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import {
  DiffPreview,
  applyDecisions,
  computeDiffs,
  computeFileDiff,
  formatUnifiedDiff,
  summarizeDiffs,
  splitLines,
  type FileChange,
} from "../src/ui/DiffPreview.tsx";

const threeChanges: FileChange[] = [
  { path: "src/a.js", oldText: "const a = 1;\n", newText: "const a = 2;\n" },
  { path: "src/b.js", oldText: "export function b() {\n  return 1;\n}\n", newText: "export function b() {\n  return 2;\n}\n" },
  { path: "src/c.js", oldText: "let c;\n", newText: "const c = 3;\n" },
];

test("splitLines drops the trailing newline and handles empty text", () => {
  assert.deepEqual(splitLines("a\nb\n"), ["a", "b"]);
  assert.deepEqual(splitLines("a\nb"), ["a", "b"]);
  assert.deepEqual(splitLines(""), []);
});

test("computeFileDiff produces a +/- hunk with line numbers", () => {
  const diff = computeFileDiff({ path: "x.js", oldText: "one\ntwo\nthree\n", newText: "one\nTWO\nthree\n" });
  assert.equal(diff.additions, 1);
  assert.equal(diff.deletions, 1);
  assert.equal(diff.changed, true);
  assert.equal(diff.hunks.length, 1);
  const types = diff.hunks[0].lines.map((line) => line.type);
  assert.ok(types.includes("del"));
  assert.ok(types.includes("add"));
  const del = diff.hunks[0].lines.find((line) => line.type === "del");
  assert.equal(del?.text, "two");
  assert.equal(del?.oldLine, 2);
});

test("computeDiffs + summarizeDiffs cover all three files", () => {
  const diffs = computeDiffs(threeChanges);
  assert.equal(diffs.length, 3);
  const totals = summarizeDiffs(diffs);
  assert.equal(totals.files, 3);
  assert.ok(totals.additions >= 3);
  assert.ok(totals.deletions >= 3);
});

test("acceptance #1 — rejecting one of three files applies the other two", () => {
  const decisions = { "src/a.js": true, "src/b.js": false, "src/c.js": true };
  const accepted = applyDecisions(threeChanges, decisions);
  assert.equal(accepted.length, 2);
  assert.deepEqual(
    accepted.map((change) => change.path),
    ["src/a.js", "src/c.js"],
  );
  // Missing decision means accept (opt-out).
  assert.equal(applyDecisions(threeChanges, {}).length, 3);
});

test("formatUnifiedDiff emits git-style headers and hunk markers", () => {
  const text = formatUnifiedDiff(computeFileDiff(threeChanges[0]));
  assert.match(text, /^--- a\/src\/a\.js/m);
  assert.match(text, /^\+\+\+ b\/src\/a\.js/m);
  assert.match(text, /^@@ -\d+,\d+ \+\d+,\d+ @@/m);
  assert.match(text, /^-const a = 1;$/m);
  assert.match(text, /^\+const a = 2;$/m);
});

test("DiffPreview renders all three files and accepts-by-default", () => {
  const html = renderToStaticMarkup(<DiffPreview changes={threeChanges} />);
  const fileCount = (html.match(/data-testid="diff-file"/g) ?? []).length;
  assert.equal(fileCount, 3);
  assert.match(html, /src\/a\.js/);
  assert.match(html, /src\/b\.js/);
  assert.match(html, /src\/c\.js/);
  assert.match(html, /3 files selected/);
  assert.match(html, /Apply 3 files/);
  assert.match(html, /data-testid="diff-accept-all"/);
  assert.match(html, /data-testid="diff-reject"/);
  assert.match(html, /data-testid="diff-hunk"/);
});

test("DiffPreview honours initial decisions in the footer count", () => {
  const html = renderToStaticMarkup(
    <DiffPreview changes={threeChanges} decisions={{ "src/b.js": false }} />,
  );
  assert.match(html, /2\/3 files selected/);
  assert.match(html, /Apply 2 files/);
  assert.match(html, /data-path="src\/b.js" data-accepted="false"/);
});