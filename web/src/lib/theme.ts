import { useCallback, useEffect, useState } from "react";

export type ThemePreference = "system" | "light" | "dark";
export type ThemeMode = "light" | "dark";

const THEME_STORAGE_KEY = "mfm-theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

function getSystemTheme(): ThemeMode {
  if (typeof window === "undefined") return "light";
  if (typeof window.matchMedia !== "function") return "light";
  try {
    return window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

export function getStoredPreference(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark") {
      return stored;
    }
    return "system";
  } catch {
    return "system";
  }
}

function persistPreference(preference: ThemePreference): void {
  try {
    if (preference === "system") {
      window.localStorage.removeItem(THEME_STORAGE_KEY);
    } else {
      window.localStorage.setItem(THEME_STORAGE_KEY, preference);
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export function applyTheme(theme: ThemeMode): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("dark", theme === "dark");
}

export function useTheme(): {
  preference: ThemePreference;
  theme: ThemeMode;
  setPreference: (next: ThemePreference) => void;
  cyclePreference: () => void;
} {
  const [preference, setPreferenceState] = useState<ThemePreference>(() =>
    getStoredPreference()
  );
  const [systemTheme, setSystemTheme] = useState<ThemeMode>(() =>
    getSystemTheme()
  );

  const theme: ThemeMode =
    preference === "system" ? systemTheme : preference;

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (preference !== "system") return;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mediaQuery = window.matchMedia(DARK_QUERY);
    const handleChange = (event: MediaQueryListEvent) => {
      setSystemTheme(event.matches ? "dark" : "light");
    };
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", handleChange);
      return () => mediaQuery.removeEventListener("change", handleChange);
    }
    if (typeof mediaQuery.addListener === "function") {
      mediaQuery.addListener(handleChange);
      return () => mediaQuery.removeListener(handleChange);
    }
  }, [preference]);

  const setPreference = useCallback((next: ThemePreference) => {
    // The listener is off outside "system", so the last known value may be stale.
    if (next === "system") setSystemTheme(getSystemTheme());
    setPreferenceState(next);
    if (typeof window !== "undefined") {
      persistPreference(next);
    }
  }, []);

  const cyclePreference = useCallback(() => {
    setPreference(
      preference === "system"
        ? "light"
        : preference === "light"
          ? "dark"
          : "system"
    );
  }, [preference, setPreference]);

  return { preference, theme, setPreference, cyclePreference };
}
