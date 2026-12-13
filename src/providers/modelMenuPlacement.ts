/**
 * Composer model menu — viewport placement math.
 *
 * The menu is portalled to <body> and positioned with viewport coordinates, so
 * it has to clamp itself instead of relying on any ancestor's padding. The
 * previous deployment anchored a 320px menu to the chip's right edge inside
 * the composer, which pushed its left edge ~15px off-screen; the first
 * characters of every row ("DEEPSEEK" → "PSEEK") were cut away. Everything
 * here is pure so the geometry is unit-testable without a browser.
 */

export const MODEL_MENU_MARGIN = 10;
export const MODEL_MENU_GAP = 8;
export const MODEL_MENU_WIDTH = 360;
export const MODEL_MENU_MIN_WIDTH = 240;
export const MODEL_MENU_MAX_HEIGHT = 440;
export const MODEL_MENU_MIN_HEIGHT = 160;

export interface MenuViewport {
  width: number;
  height: number;
}

export interface MenuAnchorBox {
  top: number;
  bottom: number;
  right: number;
}

export interface ModelMenuPlacement {
  left: number;
  width: number;
  maxHeight: number;
  /** Set when the menu opens above the anchor (bottom-aligned to it). */
  bottom?: number;
  /** Set when the menu opens below the anchor (top-aligned to it). */
  top?: number;
}

/**
 * Placement that keeps the menu fully inside `viewport` with a positive
 * margin on every side, at any width — narrow phones included.
 */
export function placeModelMenu(anchor: MenuAnchorBox, viewport: MenuViewport): ModelMenuPlacement {
  const margin = MODEL_MENU_MARGIN;
  const gap = MODEL_MENU_GAP;
  const vw = Math.max(0, viewport.width);
  const vh = Math.max(0, viewport.height);

  // Never wider than the viewport: below the minimum the margins win.
  const width = Math.min(MODEL_MENU_WIDTH, Math.max(0, vw - margin * 2));
  const maxLeft = Math.max(margin, vw - width - margin);
  const left = Math.min(Math.max(anchor.right - width, margin), maxLeft);

  const spaceAbove = Math.max(0, anchor.top - margin - gap);
  const spaceBelow = Math.max(0, vh - anchor.bottom - margin - gap);

  // Neither side fits a usable menu (short landscape phone): cover the
  // viewport instead of hanging off an edge.
  if (Math.max(spaceAbove, spaceBelow) < MODEL_MENU_MIN_HEIGHT) {
    return { left, width, maxHeight: Math.max(0, vh - margin * 2), top: margin };
  }

  let openUp = spaceAbove >= spaceBelow;
  if (openUp && spaceAbove < MODEL_MENU_MIN_HEIGHT) openUp = false;
  if (!openUp && spaceBelow < MODEL_MENU_MIN_HEIGHT) openUp = true;

  const space = openUp ? spaceAbove : spaceBelow;
  const maxHeight = Math.min(MODEL_MENU_MAX_HEIGHT, Math.max(MODEL_MENU_MIN_HEIGHT, space));
  return openUp
    ? { left, width, maxHeight, bottom: vh - anchor.top + gap }
    : { left, width, maxHeight, top: anchor.bottom + gap };
}

/**
 * Clamp an already-rendered menu box back inside the viewport. Used as a
 * post-render safety net: if fonts, zoom or CSS min-width make the real box
 * wider than the computed one, the menu is nudged rather than clipped.
 * Returns `undefined` when the box already sits inside the safe area.
 */
export function clampMenuBox(
  box: { left: number; width: number },
  viewport: MenuViewport,
): { left: number; width: number } | undefined {
  const margin = MODEL_MENU_MARGIN;
  // No layout (jsdom, display:none, pre-paint): nothing to clamp, and clamping
  // a zero-width box would loop forever on the state update.
  if (!(box.width > 0)) return undefined;
  const vw = Math.max(0, viewport.width);
  const width = Math.min(box.width, Math.max(0, vw - margin * 2));
  const maxLeft = Math.max(margin, vw - width - margin);
  const left = Math.min(Math.max(box.left, margin), maxLeft);
  const changed = Math.abs(width - box.width) > 0.5 || Math.abs(left - box.left) > 0.5;
  if (!changed) return undefined;
  return { left: Math.round(left), width: Math.round(width) };
}
