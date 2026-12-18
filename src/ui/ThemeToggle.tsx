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

function ThemeIcon({ icon }: { icon: OaTheme }): ReactElement {
  return (
    <svg
      className="oa-icon oa-theme-icon"
      data-icon={icon}
      width={17}
      height={17}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {icon === "dark" ? (
        <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z" />
      ) : (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2" />
          <path d="M12 20v2" />
          <path d="M4.93 4.93l1.42 1.42" />
          <path d="M17.66 17.66l1.41 1.41" />
          <path d="M2 12h2" />
          <path d="M20 12h2" />
          <path d="M4.93 19.07l1.42-1.42" />
          <path d="M17.66 6.34l1.41-1.41" />
        </>
      )}
    </svg>
  );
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
      className="oa-icon-btn oa-theme-toggle"
      data-testid="theme-toggle"
      data-theme-value={theme}
      data-target-theme={target}
      data-icon={target}
      aria-label={`切换到${label}主题`}
      title={`切换到${label}主题`}
      onClick={onToggle}
      style={{ color: "var(--oa-text-secondary, #3d3d3d)" }}
    >
      <ThemeIcon icon={target} />
    </button>
  );
}
