/**
 * Model picker — pinned Auto / Auto Router rows (OA-AUTO-PIN-20261214).
 *
 * Live 2026-12-14: after picking any model by hand, the only way back to Auto
 * was typing "auto" into the search box; the match lived inside the OpenRouter
 * section. These tests pin the rule that Auto is the picker's first row (and
 * stays first while searching) and that it is not rendered twice.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  AUTO_PIN_ROUTER_KEY,
  autoPinEntries,
  autoPinMatchesQuery,
  buildModelGroups,
  filterModelGroups,
  pickerEntryKey,
  withoutPinnedVariants,
} from "../src/providers/modelPicker.ts";
import { chatModelOptions, DEFAULT_MODEL_ID, DEFAULT_PROVIDER } from "../src/providers/settings.ts";
import { composerModelChipLabel } from "../src/providers/composerModels.ts";

const options = chatModelOptions();

test("Auto is the first pinned row; Auto Router follows when the catalog lists it", () => {
  const pins = autoPinEntries(options, DEFAULT_PROVIDER, DEFAULT_MODEL_ID);
  assert.deepEqual(pins.map((pin) => pin.label), ["Auto", "Auto Router"]);
  assert.equal(pickerEntryKey(pins[0].entry), `${DEFAULT_PROVIDER}/${DEFAULT_MODEL_ID}`);
  assert.equal(pickerEntryKey(pins[1].entry), AUTO_PIN_ROUTER_KEY);
  // The pinned row is the real catalog entry, not a synthetic label.
  assert.match(pins[0].entry.name, /DeepSeek/i);
});

test("the pinned Auto row survives a missing Auto Router entry", () => {
  const withoutRouter = options.filter((option) => `${option.provider}/${option.id}` !== AUTO_PIN_ROUTER_KEY);
  const pins = autoPinEntries(withoutRouter, DEFAULT_PROVIDER, DEFAULT_MODEL_ID);
  assert.deepEqual(pins.map((pin) => pin.label), ["Auto"]);
});

test("searching 'auto' matches both pins; model queries still match Auto's real route", () => {
  const pins = autoPinEntries(options, DEFAULT_PROVIDER, DEFAULT_MODEL_ID);
  assert.deepEqual(pins.filter((pin) => autoPinMatchesQuery(pin, "auto")).map((pin) => pin.label), [
    "Auto",
    "Auto Router",
  ]);
  assert.equal(autoPinMatchesQuery(pins[0], "deepseek flash"), true);
  assert.equal(autoPinMatchesQuery(pins[0], "gpt-5.5"), false);
  assert.equal(autoPinMatchesQuery(pins[0], "   "), true);
  assert.equal(autoPinMatchesQuery(pins[1], "openrouter auto"), true);
});

test("pinned variants are removed from sections, never duplicated", () => {
  const groups = buildModelGroups(options);
  const pins = autoPinEntries(options, DEFAULT_PROVIDER, DEFAULT_MODEL_ID);
  const pinnedKeys = pins.map((pin) => pickerEntryKey(pin.entry));
  const stripped = withoutPinnedVariants(groups, pinnedKeys);
  const flat = stripped.flatMap((group) => group.variants.map((variant) => pickerEntryKey(variant)));
  for (const key of pinnedKeys) assert.equal(flat.includes(key), false, `${key} must not render below the pins`);
  assert.equal(flat.length, groups.reduce((sum, group) => sum + group.variants.length, 0) - pinnedKeys.length);
  // The input list is untouched (React memo state must stay stable).
  assert.ok(groups.some((group) => group.variants.some((variant) => pinnedKeys.includes(pickerEntryKey(variant)))));
});

test("with Auto pinned first, searching for a model never hides it behind sections", () => {
  const groups = buildModelGroups(options);
  const pins = autoPinEntries(options, DEFAULT_PROVIDER, DEFAULT_MODEL_ID);
  const visiblePins = pins.filter((pin) => autoPinMatchesQuery(pin, "auto"));
  const visibleGroups = withoutPinnedVariants(
    filterModelGroups(groups, "auto"),
    pins.map((pin) => pickerEntryKey(pin.entry)),
  );
  assert.equal(visiblePins[0].label, "Auto");
  assert.ok(visibleGroups.every((group) => group.key !== "deepseek-flash"));
});

test("selecting Auto keeps the chip in sync with the real routed model", () => {
  const pins = autoPinEntries(options, DEFAULT_PROVIDER, DEFAULT_MODEL_ID);
  const chip = composerModelChipLabel(
    { provider: pins[0].entry.provider, modelId: pins[0].entry.id },
    pins[0].entry.name,
  );
  assert.match(chip, /^Auto · /);
  assert.ok(chip.includes(pins[0].entry.name), "chip names the model Auto actually sends");
});
