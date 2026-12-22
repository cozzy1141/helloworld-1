/**
 * Model picker V2 — menu geometry, chip label and near-duplicate folding.
 *
 * The live picker's menu was anchored to the chip's right edge inside the
 * composer: on a 1440px desktop its 320px box started ~15px left of the
 * viewport, so every row lost its first characters ("DEEPSEEK" → "PSEEK").
 * These tests pin the placement maths (left edge inside the viewport at any
 * width, including 540px and short landscape), the chip label (tier + model
 * name) and the name-level folding that removed the last look-alike rows.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  clampMenuBox,
  MODEL_MENU_MARGIN,
  MODEL_MENU_MAX_HEIGHT,
  MODEL_MENU_WIDTH,
  placeModelMenu,
} from "../src/providers/modelMenuPlacement.ts";
import {
  buildModelGroups,
  canonicalModelKey,
  filterModelGroups,
  pickerEntryKey,
} from "../src/providers/modelPicker.ts";
import { composerModelChipLabel, composerModelLabel, COMPOSER_MODEL_PRESETS } from "../src/providers/composerModels.ts";
import { chatModelOptions, DEFAULT_MODEL_ID, DEFAULT_PROVIDER } from "../src/providers/settings.ts";

const chip = (right: number, top = 800, height = 30) => ({ right, top, bottom: top + height });

function assertInsideViewport(
  placement: { left: number; width: number; maxHeight: number; top?: number; bottom?: number },
  viewport: { width: number; height: number },
) {
  assert.ok(placement.left >= MODEL_MENU_MARGIN, `left ${placement.left} clears the viewport edge`);
  assert.ok(
    placement.left + placement.width <= viewport.width - MODEL_MENU_MARGIN,
    `right edge ${placement.left + placement.width} stays inside ${viewport.width}`,
  );
  assert.ok(placement.maxHeight > 0);
  assert.ok(placement.top === undefined || placement.bottom === undefined, "exactly one vertical anchor");
  if (placement.top !== undefined) {
    assert.ok(placement.top >= 0, "menu top is on screen");
    assert.ok(placement.top + placement.maxHeight <= viewport.height, "menu does not overflow the bottom");
  }
  if (placement.bottom !== undefined) {
    assert.ok(placement.bottom >= 0 && placement.bottom <= viewport.height, "menu bottom is on screen");
    assert.ok(placement.bottom + placement.maxHeight <= viewport.height + 0.001, "menu does not overflow the top");
  }
}

test("menu never leaves the viewport: desktop widths", () => {
  for (const width of [1440, 1280, 1024, 768]) {
    const viewport = { width, height: 800 };
    // Chip hard against the left edge is the case the live build clipped.
    for (const right of [60, 200, width / 2, width - 40]) {
      const placement = placeModelMenu(chip(right), viewport);
      assertInsideViewport(placement, viewport);
      assert.equal(placement.width, MODEL_MENU_WIDTH);
    }
  }
});

test("menu never leaves the viewport: 540px phone, portrait and landscape", () => {
  for (const viewport of [{ width: 540, height: 720 }, { width: 540, height: 420 }, { width: 360, height: 640 }]) {
    for (const right of [40, 180, 320, viewport.width]) {
      const placement = placeModelMenu(chip(right, viewport.height - 60), viewport);
      assertInsideViewport(placement, viewport);
    }
  }
});

test("a short landscape phone flips the menu instead of clipping it", () => {
  const viewport = { width: 540, height: 420 };
  // Chip near the bottom: no room above, so the menu opens upwards.
  const up = placeModelMenu(chip(300, 360), viewport);
  assert.equal(up.bottom, viewport.height - 360 + 8);
  assertInsideViewport(up, viewport);
  // Chip near the top: the menu drops below it.
  const down = placeModelMenu(chip(300, 20), viewport);
  assert.equal(down.top, 50 + 8);
  assertInsideViewport(down, viewport);
});

test("degenerate viewports still keep the menu on screen", () => {
  for (const viewport of [{ width: 320, height: 200 }, { width: 240, height: 240 }, { width: 200, height: 300 }]) {
    const placement = placeModelMenu(chip(viewport.width / 2, viewport.height / 2), viewport);
    assertInsideViewport(placement, viewport);
    assert.ok(placement.maxHeight <= MODEL_MENU_MAX_HEIGHT);
  }
});

test("post-render clamp nudges an off-screen box back inside", () => {
  const viewport = { width: 1440, height: 900 };
  // The live symptom: menu starts at -15px.
  assert.deepEqual(clampMenuBox({ left: -15, width: 320 }, viewport), { left: MODEL_MENU_MARGIN, width: 320 });
  // A box wider than the viewport is narrowed, not clipped.
  const wide = clampMenuBox({ left: 0, width: 1600 }, viewport);
  assert.ok(wide);
  assert.equal(wide.width, 1440 - MODEL_MENU_MARGIN * 2);
  // Already inside: no state churn.
  assert.equal(clampMenuBox({ left: 100, width: 360 }, viewport), undefined);
});

test("chip shows the model name next to the tier", () => {
  const auto = { provider: DEFAULT_PROVIDER, modelId: DEFAULT_MODEL_ID };
  assert.equal(composerModelLabel(auto), "Auto");
  assert.equal(composerModelChipLabel(auto, "DeepSeek V4.1 Flash 1017"), "Auto · DeepSeek V4.1 Flash 1017");
  // Unknown catalog name falls back to the id rather than an empty chip.
  assert.equal(composerModelChipLabel(auto), "Auto · deepseek-flash");
  // A catalog pick is its own tier: the name alone, no "id · id".
  assert.equal(
    composerModelChipLabel({ provider: "anthropic", modelId: "claude-opus-4-5" }, "Claude Opus 4.5"),
    "Claude Opus 4.5",
  );
  assert.equal(
    composerModelChipLabel({ provider: "anthropic", modelId: "claude-opus-4-5" }),
    "claude-opus-4-5",
  );
  for (const preset of COMPOSER_MODEL_PRESETS) {
    const label = composerModelChipLabel({ provider: preset.provider, modelId: preset.modelId }, preset.label);
    assert.equal(label, preset.label, "no duplicated name when it equals the tier label");
  }
});

test("dotted and dashed spellings of one model fold onto a single group", () => {
  assert.equal(canonicalModelKey("claude-opus-4.5"), "claude-opus-4.5");
  assert.equal(canonicalModelKey("claude-opus-4-5"), "claude-opus-4-5");
  const groups = buildModelGroups(chatModelOptions());
  const opus = groups.filter((group) => group.key.replace(/[.-]/g, "") === "claudeopus45");
  assert.equal(opus.length, 1, "4.5 / 4-5 are one row, not two");
  assert.equal(opus[0].preferred.provider, "anthropic", "the vendor's own entry stays the default");
  assert.ok(opus[0].variants.some((variant) => variant.provider === "openrouter"));
});

test("no two rows share the same visible name", () => {
  const groups = buildModelGroups(chatModelOptions());
  const names = new Map<string, string[]>();
  for (const group of groups) {
    const identity = group.name.toLowerCase().replace(/[^a-z0-9]+/g, "");
    names.set(identity, [...(names.get(identity) ?? []), group.key]);
  }
  const duplicates = [...names.entries()].filter(([, keys]) => keys.length > 1);
  assert.deepEqual(duplicates, [], "look-alike rows are folded into variants");
});

test("folding keeps every catalog entry selectable exactly once", () => {
  const options = chatModelOptions();
  const groups = buildModelGroups(options);
  const keys = groups.flatMap((group) => group.variants.map((variant) => pickerEntryKey(variant)));
  assert.equal(keys.length, options.length);
  assert.equal(new Set(keys).size, options.length);
  // Snapshot-size relative: the exact row count grows with every models.dev refresh.
  assert.ok(groups.length < options.length, `folded ${options.length} entries into ${groups.length} rows`);
  for (const group of groups) {
    assert.equal(pickerEntryKey(group.preferred), pickerEntryKey(group.variants[0]));
  }
});

test("search by dotted version finds the folded row once", () => {
  const groups = buildModelGroups(chatModelOptions());
  const hits = filterModelGroups(groups, "claude opus 4.5");
  assert.ok(hits.length >= 1);
  assert.equal(new Set(hits.map((group) => group.name)).size, hits.length);
});
