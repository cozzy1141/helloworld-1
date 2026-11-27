// Render probe (component-level, react-dom/server) — real render of all 11 P0
// session entry types through the Wave3 SessionTree, plus DiffPreview with
// injected FileChanges. This complements the browser E2E (whose default shell
// session only contains `message` entries). Bundled with esbuild and run in node.
import { renderToStaticMarkup } from "react-dom/server";
import { writeFileSync } from "node:fs";

import { SessionTree, treeNodeLabel } from "../../src/ui/SessionTree.tsx";
import { DiffPreview } from "../../src/ui/DiffPreview.tsx";
import { SessionManager } from "../../src/session/manager.ts";

const ts = "2026-11-27T00:00:00.000Z";
let seq = 0;
const entries: any[] = [];
function add(kind: string, rest: Record<string, unknown>) {
  const id = `${kind}-${++seq}`;
  const parentId = entries.length ? entries[entries.length - 1].id : null;
  const e = { id, parentId, timestamp: ts, type: kind, ...rest };
  entries.push(e);
  return e;
}

// The 11 P0 entry types (src/compaction/entries.ts ENTRY_TYPES), chained.
add("message", { message: { role: "user", content: "hello entry" } });
add("compaction", { summary: "compaction summary text", firstKeptEntryId: "none", tokensBefore: 12 });
add("branch_summary", { summary: "branch summary text", fromId: "x" });
add("custom_message", { customType: "note", content: "custom message body" });
add("context_edit", { targetId: "t", replacement: "replaced" });
add("model_change", { modelId: "m" });
add("thinking_level_change", { level: "high" });
add("label", { label: "L" });
add("session_info", { name: "S" });
add("custom", { foo: 1 });
add("system_checkpoint", { point: "p" });

const manager = SessionManager.inMemory({ entries, systemPrompt: "sys" });
const treeHtml = renderToStaticMarkup(<SessionTree manager={manager} showIds />);

const nodeCount = (treeHtml.match(/data-testid="tree-node"/g) || []).length;
const perType = entries.map((e) => ({
  type: e.type,
  hasNode: treeHtml.includes(`data-type="${e.type}"`),
  label: treeNodeLabel(e as any),
}));

const changes = [
  { path: "src/a.ts", oldText: "a\nb\nc", newText: "a\nB\nc" },
  { path: "src/new.ts", oldText: "", newText: "added line" },
];
const diffHtml = renderToStaticMarkup(<DiffPreview changes={changes} />);
const diffFileCount = (diffHtml.match(/data-testid="diff-file"/g) || []).length;
const diffHunkCount = (diffHtml.match(/data-testid="diff-hunk"/g) || []).length;
const diffLineCount = (diffHtml.match(/data-testid="diff-line"/g) || []).length;

const out = { nodeCount, perType, diffFileCount, diffHunkCount, diffLineCount };
const EVID = "/work/one-agent/eval/acceptance-evidence";
writeFileSync(`${EVID}/render-probe.json`, JSON.stringify(out, null, 2));
writeFileSync(`${EVID}/session-tree-11types.html`, treeHtml);
writeFileSync(`${EVID}/diff-preview.html`, diffHtml);
console.log(JSON.stringify(out, null, 2));