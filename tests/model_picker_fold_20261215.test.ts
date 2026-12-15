/**
 * Composer model picker — default-collapsed groups and shortcut dedup
 * (OA-PICKER-FOLD-20261215).
 *
 * Live 2026-12-15: the picker listed ~263 rows fully expanded and the
 * "最近使用" area repeated the same model that sat in the provider section
 * below. These tests pin the pure rules: shortcut (recent/favourite) models
 * remove their whole canonical group from the sections below, duplicate
 * variants of one group collapse to one shortcut row, and search still
 * reaches a model whose shortcut row does not match the query.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  buildModelGroups,
  dedupeEntriesByGroup,
  entryMatchesQuery,
  filterModelGroups,
  groupKeyForEntry,
  pickerEntryKey,
  resolveEntryKeys,
  sectionGroups,
  withoutShortcutGroups,
} from "../src/providers/modelPicker.ts";
import { chatModelOptions } from "../src/providers/settings.ts";

const groups = buildModelGroups(chatModelOptions());

test("a shortcut entry drops its whole canonical group from the sections below", () => {
  const gpt4o = groups.find((group) => group.key === "gpt-4o");
  assert.ok(gpt4o, "gpt-4o group exists");
  const variants = gpt4o!.variants.map(pickerEntryKey);
  assert.ok(variants.length > 1);
  // Whichever spelling was used recently/favourited, the same model group goes.
  for (const key of variants) {
    const filtered = withoutShortcutGroups(groups, [key]);
    assert.equal(filtered.length, groups.length - 1);
    assert.equal(filtered.some((group) => group.key === "gpt-4o"), false);
  }
  assert.equal(withoutShortcutGroups(groups, []).length, groups.length);
  assert.equal(groups.some((group) => group.key === "gpt-4o"), true, "input is untouched");
});

test("recents/favourites never double-count a model across their areas", () => {
  const recent = resolveEntryKeys(groups, ["openai/gpt-4o"]);
  const favorite = resolveEntryKeys(groups, ["openrouter/openai/gpt-4o", "anthropic/claude-opus-4-5"]);
  const recentGroupKeys = new Set(recent.map((entry) => groupKeyForEntry(groups, entry)));
  const favoritesAfterDedup = dedupeEntriesByGroup(
    groups,
    favorite.filter((entry) => !recentGroupKeys.has(groupKeyForEntry(groups, entry))),
  );
  assert.deepEqual(favoritesAfterDedup.map(pickerEntryKey), ["anthropic/claude-opus-4-5"]);
  const shortcutKeys = [...recent, ...favoritesAfterDedup].map(pickerEntryKey);
  const sections = sectionGroups(withoutShortcutGroups(groups, shortcutKeys));
  const sectionCount = sections.reduce((sum, section) => sum + section.groups.length, 0);
  assert.equal(sectionCount, groups.length - 2, "one row per model: 2 shortcut groups + sections = total");
  const allSectionKeys = sections.flatMap((section) => section.groups.map((group) => group.key));
  assert.equal(allSectionKeys.includes("gpt-4o"), false);
  assert.equal(allSectionKeys.includes("claude-opus-4-5"), false);
});

test("two variants of one model collapse to a single shortcut row, preserving order", () => {
  const entries = resolveEntryKeys(groups, [
    "openai/gpt-4o",
    "openrouter/openai/gpt-4o",
    "anthropic/claude-opus-4-5",
  ]);
  assert.equal(entries.length, 3);
  const deduped = dedupeEntriesByGroup(groups, entries);
  assert.deepEqual(deduped.map(pickerEntryKey), ["openai/gpt-4o", "anthropic/claude-opus-4-5"]);
});

test("search reaches a group even when the recent spelling does not match the query", () => {
  const recent = resolveEntryKeys(groups, ["openai/gpt-4o"]);
  const query = "openrouter gpt-4o";
  const recentVisible = recent.filter((entry) => entryMatchesQuery(entry, query));
  assert.equal(recentVisible.length, 0, "recent openai spelling does not match the openrouter token");
  const visibleGroups = filterModelGroups(groups, query);
  const sections = sectionGroups(
    withoutShortcutGroups(visibleGroups, recentVisible.map(pickerEntryKey)),
  );
  assert.ok(
    sections.some((section) => section.groups.some((group) => group.key === "gpt-4o")),
    "canonical group is still reachable while searching",
  );
});
