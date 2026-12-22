/**
 * OA-VERIFY48-SEARCH-SNIPPET — independent guard for global-search snippets.
 *
 * Surface: `windowSnippet` / `searchDocuments` (the global search overlay's
 * result rows). Two defects were found on beta 630ccd9:
 *
 *  1. `windowSnippet` appended the leading ellipsis *after* budgeting the
 *     window. A left-clipped match that reached the right edge therefore lost
 *     its last character to the final truncation, contradicting the documented
 *     "the match stays fully visible" contract.
 *  2. `searchDocuments` highlighted `tokens[0].length` at the earliest token's
 *     position. For a multi-token query whose earliest match is not the first
 *     token, the highlighted span was the wrong length (e.g. query
 *     "bar toolongtoken" over body "toolongtoken bar" marked "too").
 *
 * The fuzz case pins both invariants over pseudo-random windows: the snippet
 * never exceeds the budget and a match that fits the budget is never cut.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  SEARCH_SNIPPET_MAX,
  searchDocuments,
  splitHighlight,
  windowSnippet,
} from "../src/app/globalSearch.ts";

test("windowSnippet keeps a left-clipped match whole", () => {
  const text = "abcdefghij".repeat(10); // 100 chars
  const index = 50;
  const matchLength = 10;
  const maxLength = 12;
  const { snippet, matchStart } = windowSnippet(text, index, matchLength, maxLength);
  assert.ok(snippet.length <= maxLength, `snippet ${snippet.length} <= ${maxLength}`);
  assert.ok(matchStart >= 0, "match is marked");
  assert.equal(
    snippet.slice(matchStart, matchStart + matchLength),
    text.slice(index, index + matchLength),
    "the whole match survives the window",
  );
});

test("multi-token query highlights the token that actually matched (body)", () => {
  const docs = [{ sessionId: "s1", title: "会话", updatedAt: 1, body: "toolongtoken bar" }];
  const [hit] = searchDocuments("bar toolongtoken", docs);
  assert.ok(hit);
  assert.equal(hit.matchLength, "toolongtoken".length);
  assert.equal(splitHighlight(hit).match, "toolongtoken");
});

test("multi-token query highlights the token that actually matched (title)", () => {
  const docs = [{ sessionId: "s1", title: "toolongtoken bar", updatedAt: 1, body: "" }];
  const [hit] = searchDocuments("bar toolongtoken", docs);
  assert.ok(hit);
  assert.equal(hit.field, "title");
  assert.equal(hit.matchLength, "toolongtoken".length);
  assert.equal(splitHighlight(hit).match, "toolongtoken");
});

test("default budget applies when maxLength is omitted", () => {
  const text = "x".repeat(500);
  const { snippet } = windowSnippet(text, 250, 5);
  assert.ok(snippet.length <= SEARCH_SNIPPET_MAX);
});

test("fuzz: snippet budget is respected and a fitting match is never cut", () => {
  let seed = 987654321;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const alphabet = "ab c";
  const randomText = (length: number) =>
    Array.from({ length }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("");

  for (let i = 0; i < 5000; i += 1) {
    const text = randomText(Math.floor(rnd() * 200));
    const index = Math.floor(rnd() * (text.length + 1));
    const matchLength = 1 + Math.floor(rnd() * 20);
    const maxLength = 8 + Math.floor(rnd() * 100);
    const { snippet, matchStart } = windowSnippet(text, index, matchLength, maxLength);
    assert.ok(snippet.length <= maxLength, `budget: ${snippet.length} <= ${maxLength}`);

    const highlighted = splitHighlight({ snippet, matchStart, matchLength });
    assert.equal(highlighted.before + highlighted.match + highlighted.after, snippet);

    if (index < text.length && matchLength <= maxLength) {
      assert.ok(matchStart >= 0, "a fitting match is marked");
      assert.equal(
        snippet.slice(matchStart, matchStart + matchLength),
        text.slice(index, index + matchLength),
        "a fitting match is not cut",
      );
    }
  }
});
