import { useSyncExternalStore } from "react";

export type ThemePreference = "system" | "light" | "dark";
export type ThemeMode = "light" | "dark";

const THEME_STORAGE_KEY = "mfm-theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

interface ThemeSnapshot {
  preference: ThemePreference;
  systemTheme: ThemeMode;
  theme: ThemeMode;
}

function resolveTheme(preference: ThemePreference, systemTheme: ThemeMode): ThemeMode {
  return preference === "system" ? systemTheme : preference;
}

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

let currentPreference: ThemePreference = getStoredPreference();
let currentSystemTheme: ThemeMode = getSystemTheme();
let currentSnapshot: ThemeSnapshot = {
  preference: currentPreference,
  systemTheme: currentSystemTheme,
  theme: resolveTheme(currentPreference, currentSystemTheme),
};

const listeners = new Set<() => void>();
let activeMediaQuery: MediaQueryList | null = null;
let activeMediaLegacy = false;
let storageListenerAttached = false;

function updateSnapshot(preference: ThemePreference, systemTheme: ThemeMode): boolean {
  const theme = resolveTheme(preference, systemTheme);
  if (
    currentSnapshot.preference === preference &&
    currentSnapshot.systemTheme === systemTheme &&
    currentSnapshot.theme === theme
  ) {
    return false;
  }
  currentPreference = preference;
  currentSystemTheme = systemTheme;
  currentSnapshot = { preference, systemTheme, theme };
  return true;
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function handleMediaChange(event: MediaQueryListEvent): void {
  if (currentPreference !== "system") return;
  const nextSystem: ThemeMode = event.matches ? "dark" : "light";
  if (updateSnapshot(currentPreference, nextSystem)) {
    applyTheme(currentSnapshot.theme);
    notifyListeners();
  }
}

function handleStorageChange(event: StorageEvent): void {
  if (event.key !== THEME_STORAGE_KEY && event.key !== null) return;
  const nextPref = getStoredPreference();
  const nextSystem = nextPref === "system" ? getSystemTheme() : currentSystemTheme;
  if (updateSnapshot(nextPref, nextSystem)) {
    syncMediaListener();
    applyTheme(currentSnapshot.theme);
    notifyListeners();
  }
}

function detachMediaListener(): void {
  if (!activeMediaQuery) return;
  if (activeMediaLegacy) {
    if (typeof activeMediaQuery.removeListener === "function") {
      activeMediaQuery.removeListener(handleMediaChange);
    }
  } else if (typeof activeMediaQuery.removeEventListener === "function") {
    activeMediaQuery.removeEventListener("change", handleMediaChange);
  }
  activeMediaQuery = null;
  activeMediaLegacy = false;
}

function syncMediaListener(): void {
  const shouldListen =
    listeners.size > 0 &&
    currentPreference === "system" &&
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function";

  if (!shouldListen) {
    detachMediaListener();
    return;
  }
  if (activeMediaQuery) return;

  try {
    const mediaQuery = window.matchMedia(DARK_QUERY);
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", handleMediaChange);
      activeMediaQuery = mediaQuery;
      activeMediaLegacy = false;
    } else if (typeof mediaQuery.addListener === "function") {
      mediaQuery.addListener(handleMediaChange);
      activeMediaQuery = mediaQuery;
      activeMediaLegacy = true;
    }
  } catch {
    // Ignore matchMedia errors in restricted environments
  }
}

function syncStorageListener(): void {
  if (typeof window === "undefined") return;
  if (listeners.size > 0 && !storageListenerAttached) {
    window.addEventListener("storage", handleStorageChange);
    storageListenerAttached = true;
  } else if (listeners.size === 0 && storageListenerAttached) {
    window.removeEventListener("storage", handleStorageChange);
    storageListenerAttached = false;
  }
}

function subscribe(listener: () => void): () => void {
  const wasEmpty = listeners.size === 0;
  if (wasEmpty) {
    updateSnapshot(getStoredPreference(), getSystemTheme());
  }
  listeners.add(listener);
  syncMediaListener();
  syncStorageListener();
  if (wasEmpty) {
    applyTheme(currentSnapshot.theme);
  }

  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      detachMediaListener();
      syncStorageListener();
    }
  };
}

function getSnapshot(): ThemeSnapshot {
  if (listeners.size === 0) {
    updateSnapshot(getStoredPreference(), getSystemTheme());
  }
  return currentSnapshot;
}

const SERVER_SNAPSHOT: ThemeSnapshot = {
  preference: "system",
  systemTheme: "light",
  theme: "light",
};

function getServerSnapshot(): ThemeSnapshot {
  return SERVER_SNAPSHOT;
}

function setThemePreference(next: ThemePreference): void {
  // The listener is off outside "system", so the last known value may be stale.
  const nextSystem = next === "system" ? getSystemTheme() : currentSystemTheme;
  const changed = updateSnapshot(next, nextSystem);
  if (typeof window !== "undefined") {
    persistPreference(next);
  }
  syncMediaListener();
  applyTheme(currentSnapshot.theme);
  if (changed) {
    notifyListeners();
  }
}

function cycleThemePreference(): void {
  const pref = currentPreference;
  setThemePreference(
    pref === "system" ? "light" : pref === "light" ? "dark" : "system"
  );
}

export function useTheme(): {
  preference: ThemePreference;
  theme: ThemeMode;
  setPreference: (next: ThemePreference) => void;
  cyclePreference: () => void;
} {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  return {
    preference: snapshot.preference,
    theme: snapshot.theme,
    setPreference: setThemePreference,
    cyclePreference: cycleThemePreference,
  };
}
