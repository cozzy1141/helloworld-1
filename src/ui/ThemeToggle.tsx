/**
 * In-UI light/dark switch.
 *
 * Initial theme = stored localStorage choice, else the system
 * `prefers-color-scheme`. Toggling persists the choice (so a refresh keeps
 * it) and stamps `data-theme` on <html> via applyOaTheme. While no stored
 * choice exists, live system-preference changes are followed; once the user
 * picks explicitly, the stored choice wins and system changes are ignored.
 */

import { useEffect, useState } from "react";
import type { ReactElement } from "react";

import {
  applyOaTheme,
  isOaTheme,
  nextOaTheme,
  persistOaTheme,
  readStoredOaTheme,
  resolveInitialOaTheme,
  type OaTheme,
} from "./theme.ts";

export function useOaTheme(): [OaTheme, () => void] {
  const [theme, setTheme] = useState<OaTheme>(() => resolveInitialOaTheme());
  // True once an explicit choice is on disk; then the system must not override.
  const [hasStoredChoice, setHasStoredChoice] = useState<boolean>(() => isOaTheme(readStoredOaTheme()));

  useEffect(() => {
    applyOaTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (hasStoredChoice) return;
    let media: MediaQueryList | undefined;
    try {
      media = window.matchMedia("(prefers-color-scheme: dark)");
    } catch {
      return;
    }
    if (!media) return;
    const onChange = (event: MediaQueryListEvent) => {
      if (isOaTheme(readStoredOaTheme())) return;
      setTheme(event.matches ? "dark" : "light");
    };
    if (typeof media.addEventListener === "function") media.addEventListener("change", onChange);
    else if (typeof media.addListener === "function") media.addListener(onChange);
    return () => {
      if (typeof media.addEventListener === "function") media.removeEventListener("change", onChange);
      else if (typeof media.removeListener === "function") media.removeListener(onChange);
    };
  }, [hasStoredChoice]);

  const toggleTheme = () => {
    const next = nextOaTheme(theme);
    persistOaTheme(next);
    setHasStoredChoice(true);
    applyOaTheme(next);
    setTheme(next);
  };

  return [theme, toggleTheme];
}

export function ThemeToggle({
  theme,
  onToggle,
}: {
  theme: OaTheme;
  onToggle: () => void;
}): ReactElement {
  const target: OaTheme = nextOaTheme(theme);
  const label = target === "dark" ? "深色" : "浅色";
  return (
    <button
      type="button"
      className="oa-theme-toggle"
      data-testid="theme-toggle"
      data-theme-value={theme}
      data-target-theme={target}
      aria-label={`切换到${label}主题`}
      title={`切换到${label}主题`}
      onClick={onToggle}
      style={{
        font: "inherit",
        fontSize: 12,
        padding: "4px 10px",
        borderRadius: 999,
        border: "1px solid var(--oa-border, #d9d9d9)",
        background: "var(--oa-surface, #ffffff)",
        color: "var(--oa-text-secondary, #3d3d3d)",
        cursor: "pointer",
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </button>
  );
}
