import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeButton } from "@/components/ui/theme-button";
import { useTheme } from "./theme";

const STORAGE_KEY = "mfm-theme";

interface FakeMediaQuery {
  media: string;
  matches: boolean;
  listeners: Set<(event: MediaQueryListEvent) => void>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  setMatches: (next: boolean) => void;
}

function installMatchMedia(initialMatches: boolean): FakeMediaQuery {
  const fake: FakeMediaQuery = {
    media: "(prefers-color-scheme: dark)",
    matches: initialMatches,
    listeners: new Set(),
    addEventListener: vi.fn(
      (type: string, listener: (event: MediaQueryListEvent) => void) => {
        if (type === "change") fake.listeners.add(listener);
      }
    ),
    removeEventListener: vi.fn(
      (type: string, listener: (event: MediaQueryListEvent) => void) => {
        if (type === "change") fake.listeners.delete(listener);
      }
    ),
    setMatches(next: boolean) {
      fake.matches = next;
      for (const listener of fake.listeners) {
        listener({ matches: next, media: fake.media } as MediaQueryListEvent);
      }
    },
  };

  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      ...fake,
      media: query,
      addEventListener: fake.addEventListener,
      removeEventListener: fake.removeEventListener,
    })),
  });

  return fake;
}

describe("useTheme", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("dark");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as { matchMedia?: unknown }).matchMedia;
    localStorage.clear();
    document.documentElement.classList.remove("dark");
  });

  it("does not write to storage on load", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const removeItem = vi.spyOn(Storage.prototype, "removeItem");

    renderHook(() => useTheme());

    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("honours a stored light or dark preference", () => {
    localStorage.setItem(STORAGE_KEY, "dark");
    const { result, unmount } = renderHook(() => useTheme());
    expect(result.current.preference).toBe("dark");
    expect(result.current.theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    unmount();

    document.documentElement.classList.remove("dark");
    localStorage.setItem(STORAGE_KEY, "light");
    const second = renderHook(() => useTheme());
    expect(second.result.current.preference).toBe("light");
    expect(second.result.current.theme).toBe("light");
    expect(document.documentElement).not.toHaveClass("dark");
  });

  it("cycles system -> light -> dark -> system", () => {
    installMatchMedia(false);
    const { result } = renderHook(() => useTheme());

    expect(result.current.preference).toBe("system");

    act(() => result.current.cyclePreference());
    expect(result.current.preference).toBe("light");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("light");

    act(() => result.current.cyclePreference());
    expect(result.current.preference).toBe("dark");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("dark");

    act(() => result.current.cyclePreference());
    expect(result.current.preference).toBe("system");
  });

  it("removes the storage key when choosing system", () => {
    localStorage.setItem(STORAGE_KEY, "dark");
    installMatchMedia(false);
    const { result } = renderHook(() => useTheme());
    expect(result.current.preference).toBe("dark");

    act(() => result.current.setPreference("system"));

    expect(result.current.preference).toBe("system");
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(result.current.theme).toBe("light");
  });

  it("updates live while the preference is system", () => {
    const media = installMatchMedia(false);
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe("light");
    expect(document.documentElement).not.toHaveClass("dark");

    act(() => media.setMatches(true));
    expect(result.current.theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");

    act(() => media.setMatches(false));
    expect(result.current.theme).toBe("light");
    expect(document.documentElement).not.toHaveClass("dark");
  });

  it("picks up a system change made while another preference was active", () => {
    const media = installMatchMedia(false);
    const { result } = renderHook(() => useTheme());

    act(() => result.current.setPreference("light"));
    act(() => media.setMatches(true));
    expect(result.current.theme).toBe("light");

    act(() => result.current.setPreference("system"));
    expect(result.current.theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
  });

  it("removes the media listener when leaving system", () => {
    const media = installMatchMedia(false);
    const { result } = renderHook(() => useTheme());

    expect(media.addEventListener).toHaveBeenCalledWith(
      "change",
      expect.any(Function)
    );

    act(() => result.current.setPreference("light"));

    expect(media.removeEventListener).toHaveBeenCalledWith(
      "change",
      expect.any(Function)
    );
  });

  it("keeps multiple ThemeButton instances synchronized with storage and DOM", () => {
    installMatchMedia(false);
    render(
      <>
        <ThemeButton />
        <ThemeButton />
      </>
    );

    const buttons = screen.getAllByRole("button", { name: /^Theme:/ });
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAttribute("aria-label", "Theme: System");
    expect(buttons[1]).toHaveAttribute("aria-label", "Theme: System");

    fireEvent.click(buttons[0]);
    expect(buttons[0]).toHaveAttribute("aria-label", "Theme: Light");
    expect(buttons[1]).toHaveAttribute("aria-label", "Theme: Light");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("light");
    expect(document.documentElement).not.toHaveClass("dark");

    fireEvent.click(buttons[1]);
    expect(buttons[0]).toHaveAttribute("aria-label", "Theme: Dark");
    expect(buttons[1]).toHaveAttribute("aria-label", "Theme: Dark");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
  });

  it("syncs preference updates received via storage events", () => {
    installMatchMedia(false);
    const { result } = renderHook(() => useTheme());
    expect(result.current.preference).toBe("system");

    act(() => {
      localStorage.setItem(STORAGE_KEY, "dark");
      window.dispatchEvent(
        new StorageEvent("storage", { key: STORAGE_KEY, newValue: "dark" })
      );
    });

    expect(result.current.preference).toBe("dark");
    expect(result.current.theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
  });
});
